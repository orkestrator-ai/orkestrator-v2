/**
 * A file approval shows each change the provider sent as its own compact
 * diff; an approval without `fileChanges` (an older bridge) is unchanged.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import {
  AGENT_INTERACTION_CONTRACT_VERSION,
  type AgentInteractionFileChange,
  type AgentInteractionRequest,
} from "@orkestrator/protocol/agent-interactions";
import { NativeAgentInteractionCard } from "./NativeAgentInteractionCard";
import { promptDraftStore } from "@/stores/promptDraftStore";
import { appCommandStore } from "@/test/app-command-store";
import { replacementHunks, unifiedDiffHunks } from "@/lib/chat/unified-diff-hunks";

afterEach(() => {
  cleanup();
  appCommandStore(promptDraftStore).getState().reset();
});

const hunk = (line: number, before: string, after: string) =>
  `--- src/parser.ts\n+++ src/parser.ts\n@@ -${line},2 +${line},2 @@\n ${"context"}\n-${before}\n+${after}\n`;

function approval(
  fileChanges?: AgentInteractionFileChange[],
  fileChangesOmitted?: number,
): AgentInteractionRequest {
  return {
    version: AGENT_INTERACTION_CONTRACT_VERSION,
    id: "approval-1",
    provider: "antigravity",
    kind: "file-approval",
    origin: "interactive-native",
    sessionId: "session-1",
    state: "pending",
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    presentation: {
      title: "Edit src/parser.ts",
      body: "File: src/parser.ts",
      questions: [
        {
          id: "decision",
          prompt: "Choose how the agent should proceed",
          required: true,
          multiple: false,
          secret: false,
          allowFreeText: false,
          options: [{ id: "allow", label: "Allow once", providerValue: "allow" }],
        },
      ],
      ...(fileChanges ? { fileChanges } : {}),
      ...(fileChangesOmitted ? { fileChangesOmitted } : {}),
    },
  };
}

const resolve = async () => ({
  result: "applied" as const,
  interactionId: "approval-1",
  sessionId: "session-1",
  revision: 2,
});

describe("approval card file changes", () => {
  test("renders each hunk as its own diff", () => {
    renderInAppCommandScope(
      <NativeAgentInteractionCard
        interaction={approval([
          {
            path: "src/parser.ts",
            diff: hunk(10, "const a = 1;", "const a = 2;"),
            additions: 1,
            deletions: 1,
          },
          {
            path: "src/parser.ts",
            diff: hunk(40, "return a;", "return a + 1;"),
            additions: 1,
            deletions: 1,
          },
        ])}
        onResolve={resolve}
      />,
    );
    const section = within(screen.getByRole("region", { name: "Proposed changes" }));
    expect(document.querySelectorAll("[data-file-change-index]").length).toBe(2);
    expect(section.getByText("@@ -10,2 +10,2 @@")).toBeTruthy();
    expect(section.getByText("@@ -40,2 +40,2 @@")).toBeTruthy();
    expect(section.getByText("+const a = 2;")).toBeTruthy();
    expect(section.getByText("-return a;")).toBeTruthy();
    expect(section.getAllByText("+1").length).toBe(2);
  });

  test("collapses after the first few and counts what was left out", () => {
    const changes = Array.from({ length: 5 }, (_, index) => ({
      path: `src/file-${index}.ts`,
      diff: hunk(1, `old ${index}`, `new ${index}`),
    }));
    renderInAppCommandScope(
      <NativeAgentInteractionCard interaction={approval(changes, 4)} onResolve={resolve} />,
    );
    expect(document.querySelectorAll("[data-file-change-index]").length).toBe(3);
    expect(screen.getByText("4 more changes not shown.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show 2 more changes" }));
    expect(document.querySelectorAll("[data-file-change-index]").length).toBe(5);
  });

  test("an approval without file changes renders as before", () => {
    renderInAppCommandScope(
      <NativeAgentInteractionCard interaction={approval()} onResolve={resolve} />,
    );
    expect(screen.queryByRole("region", { name: "Proposed changes" }) === null).toBe(true);
    expect(screen.getByText("File: src/parser.ts")).toBeTruthy();
  });
});

describe("unified diff rows", () => {
  test("skips file headers, numbers lines and bounds rows", () => {
    const { hunks, truncated } = unifiedDiffHunks(hunk(5, "a", "b"));
    expect(truncated).toBe(false);
    expect(hunks).toHaveLength(1);
    expect(
      hunks[0]!.lines.map((line) => [line.type, line.text, line.oldLine, line.newLine]),
    ).toEqual([
      ["context", "context", 5, 5],
      ["remove", "a", 6, null],
      ["add", "b", null, 6],
    ]);
    expect(unifiedDiffHunks("+a\n+b\n+c\n", 2)).toMatchObject({ truncated: true });
    expect(unifiedDiffHunks("@@ diff omitted @@").hunks[0]!.header).toBe("@@ diff omitted @@");
  });

  test("whole texts read as a replacement", () => {
    const { hunks } = replacementHunks("one\n", "two\nthree\n");
    expect(hunks[0]!.lines.map((line) => `${line.type}:${line.text}`)).toEqual([
      "remove:one",
      "add:two",
      "add:three",
    ]);
  });
});
