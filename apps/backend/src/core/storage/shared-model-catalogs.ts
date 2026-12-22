import { CODEX_REASONING_EFFORTS } from "@orkestrator/protocol/codex-model-catalog";
import { AGENT_PLATFORMS, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { AgentModel } from "@orkestrator/protocol/native-agent";
import type {
  AgentModelCatalogCache,
  ClaudeModelCatalogEntry,
  ClaudeModelCatalogSnapshot,
  CodexModelCatalogEntry,
} from "../models.js";
import { isNonBlankString, isOneOf, isRecord } from "./shared-core.js";

/**
 * How long a host model catalogue is trusted while the application stays open
 * before a picker's read refreshes it in the background: six hours. A provider
 * ships a new model with no signal to this machine, so without an age limit a
 * list seeded once stayed frozen until someone pressed Refresh in Settings.
 */
export const AGENT_MODEL_CATALOG_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/** The same limit when the application or the backend has just started: one hour. */
export const AGENT_MODEL_CATALOG_RESTART_MAX_AGE_MS = 60 * 60 * 1000;

/** The last time this host itself confirmed a platform's catalogue, and with which agent version. */
export type HostModelCatalogCheck = { version: string; at: string };
export type HostModelCatalogChecks = Partial<Record<AgentPlatform, HostModelCatalogCheck>>;

export function parseHostModelCatalogChecks(value: unknown): HostModelCatalogChecks {
  const checks: HostModelCatalogChecks = {};
  if (!isRecord(value)) return checks;
  for (const agent of AGENT_PLATFORMS) {
    const check = value[agent];
    if (!isRecord(check) || !isNonBlankString(check.version)) continue;
    if (typeof check.at !== "string" || !Number.isFinite(Date.parse(check.at))) continue;
    checks[agent] = { version: check.version, at: check.at };
  }
  return checks;
}

/** Who reported a list being saved by `cacheAgentModelCatalog`. */
export type AgentModelCatalogSource = {
  /** This host's own agent, at this version. Omitted, the last host check stands. */
  hostVersion?: string;
  /** Save only when no list is saved: a container's agent may be an older version. */
  fillOnly?: boolean;
};

/**
 * How often an unchanged catalogue re-confirms its `updatedAt`: hourly. Live
 * bridge reads re-cache the same list on every picker refresh, and rewriting
 * the store for each would be a write per read.
 */
export const AGENT_MODEL_CATALOG_RECONFIRM_INTERVAL_MS = 60 * 60 * 1000;

export function isClaudeModelCatalogSnapshot(
  value: unknown,
  environmentId: string,
): value is ClaudeModelCatalogSnapshot {
  if (
    !isRecord(value) ||
    value.environmentId !== environmentId ||
    !Array.isArray(value.models) ||
    !isOneOf(value.source, ["sdk", "last-known-good", "fallback"]) ||
    typeof value.fetchedAt !== "string" ||
    !Number.isFinite(Date.parse(value.fetchedAt)) ||
    typeof value.stale !== "boolean"
  ) {
    return false;
  }

  const effortLevels = ["low", "medium", "high", "xhigh", "max"] as const;
  return (
    value.models.every((model) => {
      if (!isRecord(model) || !isNonBlankString(model.id) || !isNonBlankString(model.name)) {
        return false;
      }
      const optionalStrings = ["resolvedModel", "description"] as const;
      if (
        optionalStrings.some(
          (field) => field in model && model[field] != null && typeof model[field] !== "string",
        )
      ) {
        return false;
      }
      const optionalBooleans = [
        "supportsFastMode",
        "supportsEffort",
        "supportsAdaptiveThinking",
        "supportsAutoMode",
      ] as const;
      if (
        optionalBooleans.some(
          (field) => field in model && model[field] != null && typeof model[field] !== "boolean",
        )
      ) {
        return false;
      }
      return (
        !("supportedEffortLevels" in model) ||
        model.supportedEffortLevels == null ||
        (Array.isArray(model.supportedEffortLevels) &&
          model.supportedEffortLevels.every((level) => isOneOf(level, effortLevels)))
      );
    }) &&
    (value.sdkVersion == null || typeof value.sdkVersion === "string") &&
    (value.cliVersion == null || typeof value.cliVersion === "string") &&
    (value.error == null || typeof value.error === "string")
  );
}

export function normalizeClaudeModelCatalogEntries(value: unknown): ClaudeModelCatalogEntry[] {
  if (!Array.isArray(value)) return [];
  const normalized: ClaudeModelCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const candidate of value) {
    if (!isRecord(candidate)) continue;
    const id = isNonBlankString(candidate.id) ? candidate.id.trim() : "";
    const name = isNonBlankString(candidate.name) ? candidate.name.trim() : "";
    if (!id || !name || seen.has(id)) continue;

    const optionalStrings = ["resolvedModel", "description"] as const;
    if (
      optionalStrings.some(
        (field) =>
          field in candidate && candidate[field] != null && typeof candidate[field] !== "string",
      )
    ) {
      continue;
    }
    const optionalBooleans = [
      "supportsFastMode",
      "supportsEffort",
      "supportsAdaptiveThinking",
      "supportsAutoMode",
    ] as const;
    if (
      optionalBooleans.some(
        (field) =>
          field in candidate && candidate[field] != null && typeof candidate[field] !== "boolean",
      )
    ) {
      continue;
    }
    const supportedEffortLevels = candidate.supportedEffortLevels;
    if (
      supportedEffortLevels != null &&
      (!Array.isArray(supportedEffortLevels) ||
        !supportedEffortLevels.every((level) =>
          isOneOf(level, ["low", "medium", "high", "xhigh", "max"] as const),
        ))
    ) {
      continue;
    }

    seen.add(id);
    normalized.push({
      id,
      ...(isNonBlankString(candidate.resolvedModel)
        ? { resolvedModel: candidate.resolvedModel.trim() }
        : {}),
      name,
      ...(isNonBlankString(candidate.description)
        ? { description: candidate.description.trim() }
        : {}),
      ...(typeof candidate.supportsFastMode === "boolean"
        ? { supportsFastMode: candidate.supportsFastMode }
        : {}),
      ...(typeof candidate.supportsEffort === "boolean"
        ? { supportsEffort: candidate.supportsEffort }
        : {}),
      ...(Array.isArray(supportedEffortLevels)
        ? { supportedEffortLevels: [...supportedEffortLevels] }
        : {}),
      ...(typeof candidate.supportsAdaptiveThinking === "boolean"
        ? { supportsAdaptiveThinking: candidate.supportsAdaptiveThinking }
        : {}),
      ...(typeof candidate.supportsAutoMode === "boolean"
        ? { supportsAutoMode: candidate.supportsAutoMode }
        : {}),
    });
  }
  return normalized;
}

export function normalizeCodexModelCatalogEntries(value: unknown): CodexModelCatalogEntry[] {
  if (!Array.isArray(value)) return [];
  const normalized: CodexModelCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const candidate of value) {
    if (!isRecord(candidate)) continue;
    const id = isNonBlankString(candidate.id) ? candidate.id.trim() : "";
    const name = isNonBlankString(candidate.name) ? candidate.name.trim() : "";
    if (!id || !name || seen.has(id)) continue;
    if (
      "description" in candidate &&
      candidate.description != null &&
      typeof candidate.description !== "string"
    ) {
      continue;
    }

    const efforts = candidate.reasoningEfforts;
    if (efforts != null && (!Array.isArray(efforts) || !efforts.every(isNonBlankString))) {
      continue;
    }
    // A newer provider can advertise well-formed effort IDs this client does not support yet.
    const reasoningEfforts = efforts
      ?.map((effort) => effort.trim())
      .filter((effort) => isOneOf(effort, CODEX_REASONING_EFFORTS));
    const defaultEffort = candidate.defaultReasoningEffort;
    if (defaultEffort != null && !isNonBlankString(defaultEffort)) continue;
    const defaultReasoningEffort = defaultEffort?.trim();

    let reasoningOptions: CodexModelCatalogEntry["reasoningOptions"];
    if (candidate.reasoningOptions != null) {
      if (!Array.isArray(candidate.reasoningOptions)) continue;
      reasoningOptions = [];
      let invalid = false;
      for (const option of candidate.reasoningOptions) {
        if (
          !isRecord(option) ||
          !isNonBlankString(option.effort) ||
          !isNonBlankString(option.label) ||
          (option.description != null && typeof option.description !== "string")
        ) {
          invalid = true;
          break;
        }
        const effort = option.effort.trim();
        if (!isOneOf(effort, CODEX_REASONING_EFFORTS)) continue;
        reasoningOptions.push({
          effort,
          label: option.label.trim(),
          ...(isNonBlankString(option.description)
            ? { description: option.description.trim() }
            : {}),
        });
      }
      if (invalid) continue;
    }

    seen.add(id);
    normalized.push({
      id,
      name,
      ...(isNonBlankString(candidate.description)
        ? { description: candidate.description.trim() }
        : {}),
      ...(reasoningEfforts ? { reasoningEfforts } : {}),
      ...(reasoningOptions ? { reasoningOptions } : {}),
      ...(isOneOf(defaultReasoningEffort, CODEX_REASONING_EFFORTS)
        ? { defaultReasoningEffort }
        : {}),
    });
  }
  return normalized;
}

export function normalizeAcpModelCatalogEntries(
  value: unknown,
  platform: "cursor" | "grok" | "pi" | "antigravity",
): AgentModel[] {
  if (!Array.isArray(value)) return [];
  const normalized: AgentModel[] = [];
  const seen = new Set<string>();
  for (const candidate of value) {
    if (!isRecord(candidate) || candidate.platform !== platform) continue;
    const id = isNonBlankString(candidate.id) ? candidate.id.trim() : "";
    const label = isNonBlankString(candidate.label) ? candidate.label.trim() : "";
    if (!id || !label || seen.has(id)) continue;
    if (
      (candidate.providerLabel != null && typeof candidate.providerLabel !== "string") ||
      (candidate.description != null && typeof candidate.description !== "string") ||
      (candidate.defaultReasoningId != null && typeof candidate.defaultReasoningId !== "string") ||
      (candidate.supportsSpeed != null && typeof candidate.supportsSpeed !== "boolean") ||
      (candidate.supportsMode != null && typeof candidate.supportsMode !== "boolean") ||
      (candidate.contextWindow != null &&
        (typeof candidate.contextWindow !== "number" ||
          !Number.isSafeInteger(candidate.contextWindow) ||
          candidate.contextWindow <= 0)) ||
      (candidate.supportsImageInput != null && typeof candidate.supportsImageInput !== "boolean") ||
      (candidate.sessionDefault != null && typeof candidate.sessionDefault !== "boolean")
    ) {
      continue;
    }
    let reasoning: AgentModel["reasoning"];
    if (candidate.reasoning != null) {
      if (!Array.isArray(candidate.reasoning)) continue;
      reasoning = [];
      const reasoningIds = new Set<string>();
      let invalid = false;
      for (const option of candidate.reasoning) {
        if (!isRecord(option)) {
          invalid = true;
          break;
        }
        const optionId = isNonBlankString(option.id) ? option.id.trim() : "";
        const optionLabel = isNonBlankString(option.label) ? option.label.trim() : "";
        if (
          !optionId ||
          !optionLabel ||
          reasoningIds.has(optionId) ||
          (option.description != null && typeof option.description !== "string") ||
          (option.annotation != null && typeof option.annotation !== "string")
        ) {
          invalid = true;
          break;
        }
        reasoningIds.add(optionId);
        reasoning.push({
          id: optionId,
          label: optionLabel,
          ...(isNonBlankString(option.description)
            ? { description: option.description.trim() }
            : {}),
          ...(isNonBlankString(option.annotation) ? { annotation: option.annotation.trim() } : {}),
        });
      }
      if (invalid) continue;
    }

    seen.add(id);
    normalized.push({
      platform,
      id,
      label,
      ...(isNonBlankString(candidate.providerLabel)
        ? { providerLabel: candidate.providerLabel.trim() }
        : {}),
      ...(isNonBlankString(candidate.description)
        ? { description: candidate.description.trim() }
        : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(isNonBlankString(candidate.defaultReasoningId)
        ? { defaultReasoningId: candidate.defaultReasoningId.trim() }
        : {}),
      ...(typeof candidate.supportsSpeed === "boolean"
        ? { supportsSpeed: candidate.supportsSpeed }
        : {}),
      ...(typeof candidate.supportsMode === "boolean"
        ? { supportsMode: candidate.supportsMode }
        : {}),
      ...(typeof candidate.contextWindow === "number"
        ? { contextWindow: candidate.contextWindow }
        : {}),
      ...(typeof candidate.supportsImageInput === "boolean"
        ? { supportsImageInput: candidate.supportsImageInput }
        : {}),
      ...(candidate.sessionDefault === true ? { sessionDefault: true } : {}),
    });
  }
  return normalized;
}

export function parsePersistedAgentModelCatalogCache(value: unknown): AgentModelCatalogCache {
  const empty: AgentModelCatalogCache = { schemaVersion: 1 };
  if (!isRecord(value) || value.schemaVersion !== 1) return empty;

  const parseCatalog = <T>(candidate: unknown, normalize: (models: unknown) => T[]) => {
    if (!isRecord(candidate)) return undefined;
    const models = normalize(candidate.models);
    if (models.length === 0) return undefined;
    const updatedAt =
      typeof candidate.updatedAt === "string" && Number.isFinite(Date.parse(candidate.updatedAt))
        ? candidate.updatedAt
        : new Date(0).toISOString();
    return { updatedAt, models };
  };

  const claude = parseCatalog(value.claude, normalizeClaudeModelCatalogEntries);
  const codex = parseCatalog(value.codex, normalizeCodexModelCatalogEntries);
  const cursor = parseCatalog(value.cursor, (models) =>
    normalizeAcpModelCatalogEntries(models, "cursor"),
  );
  const grok = parseCatalog(value.grok, (models) =>
    normalizeAcpModelCatalogEntries(models, "grok"),
  );
  const pi = parseCatalog(value.pi, (models) => normalizeAcpModelCatalogEntries(models, "pi"));
  const antigravity = parseCatalog(value.antigravity, (models) =>
    normalizeAcpModelCatalogEntries(models, "antigravity"),
  );
  return {
    schemaVersion: 1,
    ...(claude ? { claude } : {}),
    ...(codex ? { codex } : {}),
    ...(cursor ? { cursor } : {}),
    ...(grok ? { grok } : {}),
    ...(pi ? { pi } : {}),
    ...(antigravity ? { antigravity } : {}),
  };
}
