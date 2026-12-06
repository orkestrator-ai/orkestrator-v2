import type { LaunchAgent } from "@/lib/agent-launch";

// The review agent table, apart from the dialog: the action bar's controller
// needs it at startup, and the dialog itself loads on first open (plan item 2003).

export type ReviewTabType = LaunchAgent;

export type ReviewAgent = LaunchAgent;

export const REVIEW_TAB_OPTIONS: Array<{
  value: ReviewTabType;
  label: string;
  agent: ReviewAgent;
  mode: "native";
}> = [
  { value: "claude", label: "Claude Native", agent: "claude", mode: "native" },
  { value: "codex", label: "Codex Native", agent: "codex", mode: "native" },
  { value: "cursor", label: "Cursor Agent", agent: "cursor", mode: "native" },
  { value: "grok", label: "Grok Build", agent: "grok", mode: "native" },
  { value: "opencode", label: "OpenCode Native", agent: "opencode", mode: "native" },
];

export function getReviewAgent(tabType: ReviewTabType): ReviewAgent {
  return REVIEW_TAB_OPTIONS.find((option) => option.value === tabType)?.agent ?? "claude";
}
