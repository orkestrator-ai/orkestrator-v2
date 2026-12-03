/**
 * Per-change diffs on a file approval (`presentation.fileChanges`): bounded,
 * validated, file-approval only, and never carried by a content-free
 * serializer.
 */
import { describe, expect, test } from "bun:test";
import {
  AGENT_INTERACTION_CONTRACT_VERSION,
  AGENT_INTERACTION_LIMITS,
  agentInteractionFileChanges,
  isAgentInteractionRequest,
  serializeAgentInteractionTelemetry,
  serializeAgentInteractionTranscriptEvent,
  type AgentInteractionFileChange,
  type AgentInteractionKind,
  type AgentInteractionRequest,
} from "./agent-interactions.js";

const CREATED_AT = 1_800_000_000_000;
const SECRET_LINE = "const apiKey = 'file-content-marker';";
const HUNK = `--- src/a.ts\n+++ src/a.ts\n@@ -1,1 +1,1 @@\n-old\n+${SECRET_LINE}\n`;

function approval(
  fileChanges?: AgentInteractionFileChange[],
  fileChangesOmitted?: number,
  kind: AgentInteractionKind = "file-approval",
): AgentInteractionRequest {
  return {
    version: AGENT_INTERACTION_CONTRACT_VERSION,
    id: "approval-1",
    provider: "grok",
    kind,
    origin: "interactive-native",
    sessionId: "session-1",
    state: "pending",
    revision: 1,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    expiresAt: CREATED_AT + 300_000,
    presentation: {
      title: "Edit file",
      body: "File: src/a.ts",
      questions: [
        {
          id: "decision",
          prompt: "Choose",
          required: true,
          multiple: false,
          secret: false,
          allowFreeText: false,
          options: [{ id: "allow", label: "Allow", providerValue: "allow" }],
        },
      ],
      ...(fileChanges ? { fileChanges } : {}),
      ...(fileChangesOmitted !== undefined ? { fileChangesOmitted } : {}),
    },
  };
}

describe("fileChanges validation", () => {
  test("accepts per-hunk diffs and whole-text changes on a file approval", () => {
    expect(isAgentInteractionRequest(approval())).toBe(true);
    expect(
      isAgentInteractionRequest(
        approval(
          [
            { path: "src/a.ts", diff: HUNK, additions: 1, deletions: 1 },
            { path: "src/a.ts", diff: HUNK },
            { path: "src/new.ts", newText: "" },
            { path: "src/b.ts", oldText: "a", newText: "b" },
          ],
          3,
        ),
      ),
    ).toBe(true);
  });

  test("rejects malformed changes, unknown keys and other kinds", () => {
    const invalid: unknown[] = [
      [],
      [{ path: "", diff: HUNK }],
      [{ path: "src/a.ts" }],
      [{ path: "src/a.ts", oldText: "only old" }],
      [{ path: "src/a.ts", diff: "" }],
      [{ path: "src/a.ts", diff: HUNK, additions: -1 }],
      [{ path: "src/a.ts", diff: HUNK, extra: true }],
      [
        {
          path: "src/a.ts",
          diff: "x".repeat(AGENT_INTERACTION_LIMITS.maxFileChangeTextLength + 1),
        },
      ],
      Array.from({ length: AGENT_INTERACTION_LIMITS.maxFileChanges + 1 }, () => ({
        path: "a",
        diff: "+x",
      })),
    ];
    for (const changes of invalid) {
      expect(isAgentInteractionRequest(approval(changes as AgentInteractionFileChange[]))).toBe(
        false,
      );
    }
    expect(isAgentInteractionRequest(approval(undefined, 0))).toBe(false);
    expect(isAgentInteractionRequest(approval(undefined, -1))).toBe(false);
    expect(
      isAgentInteractionRequest(approval([{ path: "a", diff: HUNK }], undefined, "permission")),
    ).toBe(false);
    expect(isAgentInteractionRequest(approval(undefined, 2, "command-approval"))).toBe(false);
  });

  test("the total across changes is bounded", () => {
    const big = "y".repeat(AGENT_INTERACTION_LIMITS.maxFileChangeTextLength);
    const changes = Array.from(
      {
        length:
          Math.ceil(
            AGENT_INTERACTION_LIMITS.maxFileChangesTotalLength /
              AGENT_INTERACTION_LIMITS.maxFileChangeTextLength,
          ) + 1,
      },
      () => ({ path: "a", diff: big }),
    );
    expect(isAgentInteractionRequest(approval(changes))).toBe(false);
  });
});

describe("agentInteractionFileChanges", () => {
  test("maps a bridge's diffs, dropping and counting what it cannot show", () => {
    expect(
      agentInteractionFileChanges(
        [
          { filePath: "src/a.ts", diff: HUNK, additions: 1, deletions: 1, before: "x" },
          { path: "src/b.ts", before: "a", after: "b" },
          { diff: HUNK },
          "not a change",
          { filePath: "src/c.ts", diff: "" },
        ],
        2,
      ),
    ).toEqual({
      fileChanges: [
        { path: "src/a.ts", diff: HUNK, additions: 1, deletions: 1 },
        { path: "src/b.ts", oldText: "a", newText: "b" },
      ],
      fileChangesOmitted: 5,
    });
  });

  test("an older bridge without diffs adds nothing", () => {
    expect(agentInteractionFileChanges(undefined, undefined)).toEqual({});
    expect(agentInteractionFileChanges([], 0)).toEqual({});
  });

  test("keeps the result inside the per-request budgets", () => {
    const hunk = `@@ -1 +1 @@\n+${"\n".repeat(30_000)}`;
    const mapped = agentInteractionFileChanges(
      Array.from({ length: 40 }, (_, index) => ({ filePath: `f${index}`, diff: hunk })),
    );
    expect(mapped.fileChanges!.length).toBeLessThan(AGENT_INTERACTION_LIMITS.maxFileChanges);
    expect(mapped.fileChanges!.length + mapped.fileChangesOmitted!).toBe(40);
    // Escaped newlines double on the wire; the request still validates.
    expect(isAgentInteractionRequest(approval(mapped.fileChanges, mapped.fileChangesOmitted))).toBe(
      true,
    );
  });
});

test("content-free serializers never carry file changes", () => {
  const request = approval([{ path: "src/secret-path.ts", diff: HUNK }], 1);
  const serialized = [
    serializeAgentInteractionTelemetry(request, "answered"),
    serializeAgentInteractionTranscriptEvent(request, {
      version: AGENT_INTERACTION_CONTRACT_VERSION,
      interactionId: request.id,
      sessionId: request.sessionId,
      action: "decline",
      resolvedAt: CREATED_AT + 10,
    }),
  ].join("\n");
  expect(serialized).not.toContain("file-content-marker");
  expect(serialized).not.toContain("secret-path");
  expect(serialized).not.toContain("fileChanges");
});
