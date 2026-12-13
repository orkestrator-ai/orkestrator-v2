import { fallbackReasoningId, reasoningOptionLabel } from "./native-agent.js";

/** Known Codex efforts. Offer only those advertised by the selected model. */
export const CODEX_REASONING_EFFORTS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
] as const;

export type CodexReasoningEffort = (typeof CODEX_REASONING_EFFORTS)[number];

const knownEfforts: ReadonlySet<string> = new Set(CODEX_REASONING_EFFORTS);
export function isCodexReasoningEffort(value: string): value is CodexReasoningEffort {
  return knownEfforts.has(value);
}

interface CodexReasoningFields {
  reasoningEfforts?: unknown;
  reasoningOptions?: unknown;
  defaultReasoningEffort?: unknown;
}

/**
 * A cache row may have labels for only some efforts. Preserve explicit empty
 * lists, including ones left empty after filtering newer Codex effort ids.
 * Older catalogues without either field used Medium and High.
 */
export function codexReasoningChoices(model: CodexReasoningFields) {
  const labels = new Map<CodexReasoningEffort, string>();
  if (Array.isArray(model.reasoningOptions)) {
    for (const option of model.reasoningOptions) {
      if (typeof option?.effort === "string" && isCodexReasoningEffort(option.effort)) {
        labels.set(
          option.effort,
          typeof option.label === "string" ? option.label : reasoningOptionLabel(option.effort),
        );
      }
    }
  }
  const ids: CodexReasoningEffort[] = Array.isArray(model.reasoningEfforts)
    ? model.reasoningEfforts.filter(isCodexReasoningEffort)
    : Array.isArray(model.reasoningOptions)
      ? Array.from(labels.keys())
      : ["medium", "high"];
  return ids.map((id) => ({ id, label: labels.get(id) ?? reasoningOptionLabel(id) }));
}

export function codexReasoning(model: CodexReasoningFields) {
  const reasoning = codexReasoningChoices(model);
  const advertised =
    typeof model.defaultReasoningEffort === "string" ? model.defaultReasoningEffort : undefined;
  return { reasoning, defaultReasoningId: fallbackReasoningId(reasoning, advertised) };
}

/**
 * Codex's shipped model catalogue, used only until a live catalogue arrives
 * (the bridge's app-server `model/list`, or the backend's cached copy of it).
 *
 * The Codex bridge, the backend's stored default and the renderer's launch and
 * settings surfaces all project this one list, so a model bump is one edit.
 *
 * These are the first rows of the pinned Codex CLI's own catalogue (0.167.0:
 * `gpt-6.1-sol`, then `gpt-6-luna`), which a ChatGPT login also served on
 * 2026-11-08. The previous `gpt-5.4` rows were refused by ChatGPT logins
 * ("not supported when using Codex with a ChatGPT account"). Efforts stop at
 * `xhigh`, the ladder every surface here labels; the live catalogue replaces
 * this list as soon as it arrives, with its full ladder.
 */
export type CodexFallbackReasoningEffort = "low" | "medium" | "high" | "xhigh";

export interface CodexFallbackModel {
  id: string;
  name: string;
  description: string;
  reasoningEfforts: readonly CodexFallbackReasoningEffort[];
  defaultReasoningEffort: CodexFallbackReasoningEffort;
}

export const CODEX_FALLBACK_MODEL_CATALOG: readonly CodexFallbackModel[] = [
  {
    id: "gpt-6.1-sol",
    name: "GPT-6.1-Sol",
    description: "Latest workhorse model for coding and everyday work.",
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
    defaultReasoningEffort: "high",
  },
  {
    id: "gpt-6-luna",
    name: "GPT-6-Luna",
    description: "Fast and affordable model for easier tasks.",
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
    defaultReasoningEffort: "high",
  },
];

/** The model a new install stores as its Codex default. */
export const DEFAULT_CODEX_MODEL_ID = "gpt-6.1-sol";

/** The reasoning effort a new install stores as its Codex default. */
export const DEFAULT_CODEX_REASONING_EFFORT: CodexFallbackReasoningEffort = "high";
