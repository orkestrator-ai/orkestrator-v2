import {
  agentSystemInstructions,
  gitHubRepositoryInstruction,
} from "@orkestrator/protocol/agent-system-instructions";
import type { GitHubRepositoryRef } from "@orkestrator/protocol/github-repository";
import { backgroundCommandInstruction } from "./background-commands.js";

/** Claude Code's Edit and Write tools refuse a file this conversation has not read. */
const READ_BEFORE_EDIT_INSTRUCTION =
  "IMPORTANT: You MUST read a file before editing or writing to it. The Edit and Write tools will fail if you have not first used the Read tool to read the file in this conversation. Always read files before attempting to modify them.";

/**
 * The claude.ai Claude Docs connector and docs skill steer reports into remote
 * docs that only an Artifact tool can open, and Orkestrator has none, so the
 * report never shows up here.
 */
const CLAUDE_DOCS_INSTRUCTION =
  "Write a requested document as that Markdown file rather than as a Claude Doc or claude.ai artifact: Orkestrator cannot open those, so the user would never see it.";

/**
 * Since Opus 5.5 the API returns a longer text block written between tool
 * calls as a summary (`markProgressNotes`), so an answer given there reaches
 * the user shortened. Claude is not told: it goes on to write "as I explained
 * above" about words nobody saw. A coordinator receives this rule too.
 */
export const FINAL_MESSAGE_INSTRUCTION =
  "The user may see only a short summary of text you write between tool calls. Brief status lines are fine there. Anything the user needs to read in full, such as the answer to a question they ask while you work, must also be in the final message of your turn. Write that message so it stands on its own: give the whole answer there, and never refer to something as explained above or earlier in the same turn.";

/** Claude Code bundles a chart-design skill; the other providers have none to name. */
const CHART_SKILL_INSTRUCTION =
  "Before you make a chart, graph or dashboard, load the `dataviz` skill when it is listed, then use Orkestrator's `chart` fence or artifact tools and theme colours for the output.";

/**
 * What a writable Claude session appends to the `claude_code` preset: the
 * instructions every provider receives, the GitHub repository's name, then
 * Claude's own.
 */
export function claudeSystemPromptAppend(
  env: NodeJS.ProcessEnv,
  repository?: GitHubRepositoryRef,
): string {
  return agentSystemInstructions([
    gitHubRepositoryInstruction(repository) ?? "",
    // Refines the general block's document rule.
    CLAUDE_DOCS_INSTRUCTION,
    CHART_SKILL_INSTRUCTION,
    READ_BEFORE_EDIT_INSTRUCTION,
    FINAL_MESSAGE_INSTRUCTION,
    // Since Claude Code 2.1.285 an Agent SDK session stops a background
    // shell command at its `timeout`, so a dev server Claude starts here
    // does not outlive the ceiling configured in Settings.
    backgroundCommandInstruction(env),
  ]);
}
