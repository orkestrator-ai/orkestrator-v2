import { describe, expect, test } from "bun:test";
import {
  INVOKE_BATCH_SMALL_READS_VERSION,
  MAX_INVOKE_BATCH_ENTRIES,
  invokeBatchVersionOf,
  isBatchableCommandDef,
  isBatchableInvocation,
  parseInvokeBatchAnswer,
  parseInvokeBatchBody,
} from "./invoke-batch";

const READ = { name: "get_projects", read: true, hotPath: false, encoded: false };

describe("invoke batches (network-bytes 2037)", () => {
  test("only plain reads may travel in a batch", () => {
    expect(isBatchableCommandDef(READ)).toBe(true);
    for (const name of ["list_github_pull_requests", "get_github_pull_request_timeline"]) {
      expect(isBatchableInvocation({ ...READ, name }, {}, undefined)).toBe(false);
    }
    expect(isBatchableCommandDef({ ...READ, read: false })).toBe(false);
    expect(isBatchableCommandDef({ ...READ, hotPath: true })).toBe(false);
    expect(isBatchableCommandDef({ ...READ, encoded: true })).toBe(false);
  });

  test("the small reads need version 2 and the first ones still need only version 1", () => {
    expect(invokeBatchVersionOf("get_projects")).toBe(1);
    expect(isBatchableCommandDef({ ...READ, name: "get_compose_draft" })).toBe(true);
    expect(invokeBatchVersionOf("get_compose_draft")).toBe(INVOKE_BATCH_SMALL_READS_VERSION);
    // The keyed form of a read is an idempotent request, sent alone.
    const workflow = { ...READ, name: "get_git_workflow" };
    expect(isBatchableInvocation(workflow, { environmentId: "e" }, undefined)).toBe(true);
    expect(isBatchableInvocation(workflow, { requestId: "r" }, undefined)).toBe(false);
  });

  test("a read that brings a question to the user waits for no other read", () => {
    for (const name of [
      "list_human_prompts",
      "list_node_ssh_prompts",
      "list_node_action_requests",
    ]) {
      expect(isBatchableCommandDef({ ...READ, name })).toBe(false);
    }
  });

  test("only the named reads may batch without the contract calling them reads", () => {
    const unclassified = { ...READ, read: false };
    expect(
      isBatchableCommandDef({ ...unclassified, name: "transcript_artifact_list_publications" }),
    ).toBe(true);
    expect(isBatchableCommandDef({ ...unclassified, name: "get_compose_draft" })).toBe(false);
    expect(isBatchableCommandDef({ ...unclassified, name: "transcript_artifact_publish" })).toBe(
      false,
    );
  });

  test("a call with a critical field or an idempotency key keeps its own request", () => {
    expect(isBatchableInvocation(READ, { projectId: "p" }, { critical: [] })).toBe(true);
    expect(isBatchableInvocation(READ, undefined, undefined)).toBe(true);
    expect(isBatchableInvocation(READ, {}, { critical: ["expected"] })).toBe(false);
    for (const key of ["idempotencyKey", "requestKey", "requestId"]) {
      expect(isBatchableInvocation(READ, { [key]: "k" }, undefined)).toBe(false);
    }
    expect(isBatchableInvocation({ ...READ, read: false }, {}, undefined)).toBe(false);
  });

  test("an answer must have one well-formed entry per call", () => {
    const answer = {
      results: [{ result: 1 }, {}, { status: 403, error: "no" }, { single: true }],
    };
    expect(parseInvokeBatchAnswer(answer, 4)).toEqual(answer.results);
    expect(parseInvokeBatchAnswer(answer, 3)).toBeNull();
    expect(parseInvokeBatchAnswer({ results: [{ status: 200, error: "x" }] }, 1)).toBeNull();
    expect(parseInvokeBatchAnswer({ results: [{ status: 500 }] }, 1)).toBeNull();
    expect(parseInvokeBatchAnswer({ results: [{ single: "yes" }] }, 1)).toBeNull();
    expect(parseInvokeBatchAnswer({ results: [[]] }, 1)).toBeNull();
    expect(parseInvokeBatchAnswer(null, 0)).toBeNull();
  });

  test("a batch body is refused when it is empty, too long, mixed or malformed", () => {
    expect(parseInvokeBatchBody({ batch: [{ command: "get_projects" }] })).toEqual({
      entries: [{ command: "get_projects" }],
    });
    for (const body of [
      { batch: [] },
      { batch: "get_projects" },
      { batch: [{ command: 1 }] },
      { batch: [null] },
      { command: "get_projects", batch: [{ command: "get_config" }] },
      { batch: Array.from({ length: MAX_INVOKE_BATCH_ENTRIES + 1 }, () => ({ command: "a" })) },
    ]) {
      expect("refused" in parseInvokeBatchBody(body as Record<string, unknown>)).toBe(true);
    }
  });
});
