import { describe, expect, test } from "bun:test";
import {
  agentSystemInstructions,
  gitHubRepositoryInstruction,
} from "@orkestrator/protocol/agent-system-instructions";
import { claudeSystemPromptAppend } from "./system-prompt-append.js";

describe("Claude's appended system prompt", () => {
  test("names the GitHub repository after the shared instructions", () => {
    const repository = { owner: "acme", name: "widget" };
    expect(claudeSystemPromptAppend({}, repository)).toStartWith(
      `${agentSystemInstructions()}\n\n${gitHubRepositoryInstruction(repository)}\n\n`,
    );
    expect(claudeSystemPromptAppend({})).not.toContain("GitHub repository is");
  });

  test("sends a chart through the dataviz skill, then into Orkestrator's own output", () => {
    const append = claudeSystemPromptAppend({});
    const instruction = append
      .split("\n")
      .find((line) => line.startsWith("Before you make a chart, graph or dashboard"));
    // Only when listed: a session without the bundled skill has nothing to load.
    expect(instruction).toContain("load the `dataviz` skill when it is listed");
    expect(instruction).toContain("`chart` fence or artifact tools");
    // Claude alone bundles the skill, so no other provider is told to load it.
    expect(agentSystemInstructions()).not.toContain("dataviz");
  });

  test("tells Claude to put answers in the final message", () => {
    const append = claudeSystemPromptAppend({});
    expect(append).toContain("must also be in the final message of your turn");
    // Only Claude's API summarizes text between tool calls.
    expect(agentSystemInstructions()).not.toContain("final message of your turn");
  });
});
