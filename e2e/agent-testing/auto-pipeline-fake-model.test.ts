import { describe, expect, test } from "bun:test";
import {
  autoPipelineDraftPrompt,
  isVerificationVerdict,
  parseAutoPipelineResult,
} from "@orkestrator/protocol/build-pipeline";
import {
  IMPLEMENTATION_HANDOVER_JSON_SCHEMA,
  parseImplementationHandover,
} from "@orkestrator/protocol/implementation-handover";
import { validateWorkflowJsonSchema } from "@orkestrator/protocol/workflow-json-schema";
import { workflowResultInstruction } from "@orkestrator/protocol/workflow-results";
import {
  FAKE_DRAFT,
  FAKE_REPLY,
  FIXTURE_FILE_TEXT,
  SHELL_TOOL,
  offeredName,
  scriptedTurn,
  taggedUserMessages,
  turnStartTags,
  verificationResult,
} from "./auto-pipeline-fake-model-script";

const KEY = "0f1e2d3c-4b5a-4968-8776-655443322110";
const tools = (...names: string[]) =>
  names.map((name) => ({ type: "function", function: { name } }));
const user = (content: string) => ({ role: "user", content });

describe("Auto-pipeline fake model script", () => {
  test("the scripted draft is a valid Auto-pipeline result", () => {
    expect(() => parseAutoPipelineResult(FAKE_DRAFT)).not.toThrow();
  });

  test("the To pipeline request is answered by calling convert_to_pipeline once, then replying", () => {
    const prompt = autoPipelineDraftPrompt();
    const first = scriptedTurn({
      messages: [user(prompt)],
      tools: tools("read", "bash", "convert_to_pipeline"),
    });
    expect(first.submits).toBe(true);
    expect(first.workflow).toBe("convert_to_pipeline");
    expect(first.step).toEqual({ kind: "tool", name: "convert_to_pipeline", input: FAKE_DRAFT });
    const after = scriptedTurn({
      messages: [user(prompt), { role: "assistant" }, { role: "tool", content: "saved" }],
      tools: tools("convert_to_pipeline"),
    });
    expect(after.step).toEqual({ kind: "text", text: FAKE_REPLY });
    expect(after.submits).toBeUndefined();
    // The runtime may namespace the tool by its MCP server.
    expect(
      scriptedTurn({ messages: [user(prompt)], tools: tools("orkestrator__convert_to_pipeline") })
        .step,
    ).toMatchObject({ kind: "tool", name: "orkestrator__convert_to_pipeline" });
  });

  test("a runtime that does not offer the tool gets a plain explanation, not a silent pass", () => {
    const turn = scriptedTurn({
      messages: [user(autoPipelineDraftPrompt())],
      tools: tools("read"),
    });
    expect(turn.step).toMatchObject({ kind: "text" });
    expect(turn.submits).toBeUndefined();
  });

  test("a validation plan reads HEAD first and submits the SHA it read", () => {
    const prompt = `Plan validation.\n${workflowResultInstruction("validation-plan", KEY)}`;
    const offered = tools(SHELL_TOOL, "submit_validation_plan");
    expect(scriptedTurn({ messages: [user(prompt)], tools: offered }).step).toEqual({
      kind: "tool",
      name: SHELL_TOOL,
      input: { command: "git rev-parse HEAD" },
    });
    const sha = "a".repeat(40);
    const submit = scriptedTurn({
      messages: [user(prompt), { role: "assistant" }, { role: "tool", content: `${sha}\n` }],
      tools: offered,
    });
    expect(submit.step).toMatchObject({
      kind: "tool",
      name: "submit_validation_plan",
      input: { resultKey: KEY, result: { headRef: sha } },
    });
  });

  test("a step that hands over a test list lists one command", () => {
    const turn = scriptedTurn({
      messages: [user(workflowResultInstruction("implementation-handover", KEY))],
      tools: tools("submit_implementation_handover"),
    });
    if (turn.step.kind !== "tool") throw new Error("The step did not hand over");
    // The submission tool refuses one that leaves out a field, which the reader below allows.
    expect(
      validateWorkflowJsonSchema(IMPLEMENTATION_HANDOVER_JSON_SCHEMA, turn.step.input.result),
    ).toEqual([]);
    const { result, testList } = parseImplementationHandover(turn.step.input.result);
    expect(result.complete).toBe(true);
    expect(testList.tests).toMatchObject([{ kind: "command", target: "git rev-parse HEAD" }]);
  });

  test("Verify passes every criterion the prompt lists", () => {
    const prompt = `Verify.\n<acceptance-criteria-json>\n[{"id":"ac-1","text":"One"},{"id":"ac-2","text":"Two"}]\n</acceptance-criteria-json>\n${workflowResultInstruction("verification-result", KEY)}`;
    const turn = scriptedTurn({
      messages: [user(prompt)],
      tools: tools("submit_verification_result"),
    });
    if (turn.step.kind !== "tool") throw new Error("Verify did not submit");
    const result = turn.step.input.result;
    expect(isVerificationVerdict(result)).toBe(true);
    expect(result).toMatchObject({
      complete: true,
      acceptanceCriteria: [
        { id: "ac-1", status: "passed" },
        { id: "ac-2", status: "passed" },
      ],
    });
    expect(verificationResult("no criteria")).toMatchObject({ acceptanceCriteria: [] });
  });

  test("an instruction carried in a system message is still found", () => {
    const turn = scriptedTurn({
      messages: [
        { role: "system", content: workflowResultInstruction("review-report", KEY) },
        user("Review the package."),
      ],
      tools: tools("mcp__orkestrator__submit_review_report"),
    });
    expect(turn.step).toMatchObject({
      kind: "tool",
      name: "mcp__orkestrator__submit_review_report",
      input: { resultKey: KEY },
    });
  });

  test("a result tool the runtime does not offer is reported, never called", () => {
    const turn = scriptedTurn({
      messages: [user(workflowResultInstruction("review-report", KEY))],
      tools: tools("read"),
    });
    expect(turn.step.kind).toBe("text");
    expect(turn.submits).toBeUndefined();
  });

  test("a write marker creates its file once; other prompts get a plain reply", () => {
    const prompt = "Write it. [write:notes/fixture.txt]";
    expect(scriptedTurn({ messages: [user(prompt)], tools: tools(SHELL_TOOL) }).step).toEqual({
      kind: "tool",
      name: SHELL_TOOL,
      input: {
        command: `mkdir -p 'notes' && printf '%s\\n' '${FIXTURE_FILE_TEXT}' > 'notes/fixture.txt'`,
      },
    });
    expect(
      scriptedTurn({
        messages: [user(prompt), { role: "assistant" }, { role: "tool", content: "" }],
      }).step,
    ).toEqual({ kind: "text", text: FAKE_REPLY });
    expect(scriptedTurn({ messages: [user("[write:../escape]")] }).step.kind).toBe("text");
    expect(scriptedTurn({ messages: [user("Hello")] }).step).toEqual({
      kind: "text",
      text: FAKE_REPLY,
    });
  });

  test("offered names match bare and MCP-namespaced spellings only", () => {
    expect(offeredName(["submit_address_findings_result"], "submit_address_findings_result")).toBe(
      "submit_address_findings_result",
    );
    expect(
      offeredName(
        ["mcp__orkestrator__submit_address_findings_result"],
        "submit_address_findings_result",
      ),
    ).toBe("mcp__orkestrator__submit_address_findings_result");
    expect(
      offeredName(
        ["mcp_orkestrator_submit_address_findings_result"],
        "submit_address_findings_result",
      ),
    ).toBe("mcp_orkestrator_submit_address_findings_result");
    expect(
      offeredName(["submit_address_findings_result_v2"], "submit_address_findings_result"),
    ).toBeUndefined();
  });
});

describe("qualification tags", () => {
  const TAG = "QATAG0A1B2C3D";

  test("a prompt that starts a turn counts its tag once", () => {
    expect(turnStartTags([user(`Build it. ${TAG} and again ${TAG}`)])).toEqual([TAG]);
  });

  test("later requests of the same turn count nothing", () => {
    expect(
      turnStartTags([
        user(`Build it. ${TAG}`),
        { role: "assistant", content: null },
        { role: "tool", content: "ok" },
      ]),
    ).toEqual([]);
    expect(turnStartTags([user(`Build it. ${TAG}`), { role: "assistant", content: "x" }])).toEqual(
      [],
    );
  });

  test("untagged, malformed and lower-case tags count nothing", () => {
    expect(turnStartTags([user("Build it.")])).toEqual([]);
    expect(turnStartTags([user("qatag0a1b2c3d QATAG0A1B")])).toEqual([]);
    expect(turnStartTags(undefined)).toEqual([]);
  });

  test("a resent prompt in a later turn counts again", () => {
    expect(
      turnStartTags([
        user(`Build it. ${TAG}`),
        { role: "assistant", content: "Done." },
        user(`Build it. ${TAG}`),
      ]),
    ).toEqual([TAG]);
  });
});

describe("tagged user messages", () => {
  const TAG = "QATAG0A1B2C3D";

  test("counts each user message that carries the tag once", () => {
    expect(
      taggedUserMessages([
        { role: "system", content: `System ${TAG}` },
        user(`Build it. ${TAG} ${TAG}`),
        { role: "assistant", content: `Echo ${TAG}` },
        user("Continue."),
        user(`Build it. ${TAG}`),
      ]),
    ).toEqual({ [TAG]: 2 });
  });

  test("a request without tags counts nothing", () => {
    expect(taggedUserMessages([user("Build it.")])).toEqual({});
    expect(taggedUserMessages(null)).toEqual({});
  });
});
