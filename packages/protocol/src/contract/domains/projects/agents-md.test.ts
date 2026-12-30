/**
 * The AGENTS.md pull request result keeps which copy of a duplicated entry
 * each change targeted, and the fingerprint it was approved against, through
 * the backend's encode and a client's decode.
 */
import { describe, expect, it } from "bun:test";
import * as Result from "effect/Result";
import { decodeCommandResult, validateCommandResult } from "../../command.js";
import { mergeProjectAgentsMdPrCommand, openProjectAgentsMdPrCommand } from "./index.js";

const result = {
  status: "opened",
  url: "https://github.com/acme/widgets/pull/9",
  branch: "orkestrator/agents-md-abc",
  baseBranch: "main",
  baseCommit: "b".repeat(40),
  headSha: "a".repeat(40),
  outcomes: [
    {
      change: { action: "remove", text: "rule", occurrence: 2, matchDigest: "0123456789abcdef" },
      result: "applied",
    },
    {
      change: { action: "replace", replaces: "a", text: "b", occurrence: 1 },
      result: "applied",
    },
    { change: { action: "add", text: "c" }, result: "already", detail: "Already there." },
  ],
};

describe("merge_project_agents_md_pr", () => {
  it("must be understood whole, and answers each outcome", () => {
    // Not `baseBranch`: a machine that predates it goes on merging as before.
    expect(mergeProjectAgentsMdPrCommand.critical).toEqual(["requestKey", "changes", "headSha"]);
    expect(mergeProjectAgentsMdPrCommand.access).toBe("admin");
    for (const answer of [
      { status: "merged", headSha: "a".repeat(40), mergeSha: "b".repeat(40) },
      { status: "waiting", waitingFor: "checks", reason: "Still running." },
      { status: "refused", reason: "The pull request has merge conflicts." },
      { status: "refused", reason: "It was closed.", pullRequest: "closed" },
    ])
      expect(Result.isSuccess(decodeCommandResult(mergeProjectAgentsMdPrCommand, answer))).toBe(
        true,
      );
  });
});

describe("open_project_agents_md_pr result", () => {
  it("round-trips the occurrence and match digest of numbered changes", () => {
    const encoded = validateCommandResult(openProjectAgentsMdPrCommand, result);
    if (!Result.isSuccess(encoded)) throw encoded.failure;
    const decoded = decodeCommandResult(openProjectAgentsMdPrCommand, encoded.success);
    if (!Result.isSuccess(decoded)) throw decoded.failure;
    expect(decoded.success).toEqual(result as never);
    expect(decoded.success.outcomes[0]?.change.occurrence).toBe(2);
  });

  it("refuses an occurrence that is not a positive integer", () => {
    for (const occurrence of [0, -1, 1.5]) {
      const decoded = decodeCommandResult(openProjectAgentsMdPrCommand, {
        ...result,
        outcomes: [{ change: { action: "remove", text: "rule", occurrence }, result: "applied" }],
      });
      expect(Result.isFailure(decoded)).toBe(true);
    }
  });
});
