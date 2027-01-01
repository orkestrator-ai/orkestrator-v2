import { describe, expect, test } from "bun:test";
import { AGENT_PLATFORMS } from "@orkestrator/protocol/agent-platforms";
import { commitValidatedResultText } from "./result-nudge.js";

const INPUT = {
  subject: "Your answer",
  submitTool: "submit_subork_answer",
  resultKey: "0b8f2c1e-key",
  digest: "d".repeat(64),
};

describe("the steer that asks for a validated result to be committed", () => {
  test.each(AGENT_PLATFORMS.map((provider) => [provider]))(
    "gives %s the digest, and a key only if it was given one",
    (provider) => {
      const text = commitValidatedResultText({ ...INPUT, provider });
      expect(text).toContain("Your answer already passed `validate_workflow_result`");
      expect(text).toContain(`\`validatedDigest\` ${JSON.stringify(INPUT.digest)}`);
      expect(text).toContain("leave `result` out");
      expect(text.includes(INPUT.resultKey)).toBe(provider !== "opencode");
      expect(text.includes("resultKey")).toBe(provider !== "opencode");
    },
  );

  test("names the output's own check, and warns against shortening a large payload", () => {
    const text = commitValidatedResultText({
      ...INPUT,
      provider: "codex",
      validateTool: "validate_brief",
      payload: "report",
    });
    expect(text).toContain("already passed `validate_brief`");
    expect(text).toContain("without shortening the report");
    expect(commitValidatedResultText({ ...INPUT, provider: "codex" })).not.toContain("shortening");
  });
});
