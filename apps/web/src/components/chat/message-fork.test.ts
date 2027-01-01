import { describe, expect, test } from "bun:test";
import { pinNativeAgentParts } from "@/lib/chat/native-agent-pinning";
import { normalizeNativeMessage } from "@/lib/chat/native-message-adapters";
import type { NativeMessage, NativeMessagePart } from "@/lib/chat/native-message-types";
import { buildPromptWithTranscriptAnnotations } from "@/lib/chat/transcript-annotations";
import {
  buildMessageForkActionKinds,
  buildMessageForkPlan,
  countForkPromptAttachments,
  findNextForkMessage,
  findPreviousForkMessage,
  forkAttachmentNotice,
  getForkPromptDraft,
  getForkPromptText,
  reconcileForkPromptDraft,
  type MessageForkBoundary,
} from "./message-fork";

function message(
  id: string,
  role: NativeMessage["role"],
  content = id,
  extra: Partial<NativeMessage> = {},
): NativeMessage {
  return {
    id,
    role,
    content,
    parts: [{ type: "text", content }],
    createdAt: "2026-07-27T12:00:00.000Z",
    ...extra,
  };
}

function withParts(
  id: string,
  role: NativeMessage["role"],
  parts: NativeMessagePart[],
  content = "",
): NativeMessage {
  return { id, role, content, parts, createdAt: "2026-07-27T12:00:00.000Z" };
}

/** Resolvers that accept everything, so a test isolates placement alone. */
const acceptAll = {
  resolvePromptBoundary: (m: NativeMessage): MessageForkBoundary => ({
    type: "message",
    messageId: m.id,
  }),
  resolveResponseBoundary: (m: NativeMessage): MessageForkBoundary => ({
    type: "message",
    messageId: m.id,
  }),
};

describe("message fork placement", () => {
  test("adds actions to every prompt and every completed transcript section", () => {
    const messages = [
      message("user-1", "user"),
      message("assistant-1a", "assistant"),
      message("assistant-1b", "assistant"),
      message("user-2", "user"),
      message("assistant-2", "assistant"),
    ];

    expect(Array.from(buildMessageForkActionKinds(messages, false))).toEqual([
      ["user-1", "prompt"],
      ["assistant-1a", "response"],
      ["assistant-1b", "response"],
      ["user-2", "prompt"],
      ["assistant-2", "response"],
    ]);
  });

  test("does not expose an unfinished response or client-only optimistic prompt", () => {
    const messages = [
      message("user-1", "user"),
      message("assistant-1", "assistant"),
      message("optimistic-user-2", "user"),
    ];

    expect(Array.from(buildMessageForkActionKinds(messages, true))).toEqual([["user-1", "prompt"]]);
  });

  test("exposes the trailing response once the turn has finished", () => {
    const messages = [message("user-1", "user"), message("assistant-1", "assistant")];

    expect(Array.from(buildMessageForkActionKinds(messages, false))).toEqual([
      ["user-1", "prompt"],
      ["assistant-1", "response"],
    ]);
  });

  test("places nothing on an empty or wholly client-only transcript", () => {
    expect(Array.from(buildMessageForkActionKinds([], false))).toEqual([]);
    expect(
      Array.from(
        buildMessageForkActionKinds(
          [message("system-local", "system"), message("optimistic-user-1", "user")],
          false,
        ),
      ),
    ).toEqual([]);
  });

  test("keeps fork actions on completed sections while the trailing row is still streaming", () => {
    const messages = [
      message("user-1", "user"),
      message("assistant-1a", "assistant"),
      message("assistant-1b", "assistant"),
    ];

    expect(Array.from(buildMessageForkActionKinds(messages, true))).toEqual([
      ["user-1", "prompt"],
      ["assistant-1a", "response"],
    ]);
  });

  test("places fork actions on each assistant section even when a system row sits between them", () => {
    const messages = [
      message("user-1", "user"),
      message("assistant-1a", "assistant"),
      message("system-local", "system"),
      message("assistant-1b", "assistant"),
    ];

    expect(Array.from(buildMessageForkActionKinds(messages, false))).toEqual([
      ["user-1", "prompt"],
      ["assistant-1a", "response"],
      ["assistant-1b", "response"],
    ]);
  });

  test("skips a section the renderer draws nothing for", () => {
    // An info-only assistant row and a results-only row both render as nothing,
    // so hanging a fork action on either would offer a button against a blank
    // block. The neighbouring sections keep theirs.
    const messages = [
      message("user-1", "user"),
      withParts("assistant-empty-parts", "assistant", []),
      withParts("assistant-blank-text", "assistant", [{ type: "text", content: "   " }]),
      withParts("assistant-results-only", "assistant", [
        { type: "tool-result", content: "exit 0" },
      ]),
      withParts("assistant-empty-group", "assistant", [
        { type: "tool-group", content: "", parts: [] },
      ]),
      withParts("assistant-tools", "assistant", [
        {
          type: "tool-group",
          content: "",
          parts: [{ type: "tool-invocation", content: "Read", toolName: "Read" }],
        },
      ]),
    ];

    expect(Array.from(buildMessageForkActionKinds(messages, false))).toEqual([
      ["user-1", "prompt"],
      ["assistant-tools", "response"],
    ]);
  });

  test("keeps a section's action after pinning moves its only part to the bottom", () => {
    /*
     * The plan is keyed by pre-pin display rows, and pinning can leave a row
     * that still renders — its `content` survives — holding no parts at all.
     * That row is the only host of the exchange's fork action, which is why
     * `NativeMessage` keeps an assistant footer with no visible part content.
     */
    const rows = [
      message("user-1", "user"),
      withParts(
        "assistant-1",
        "assistant",
        [
          {
            type: "subagent",
            content: "Explore",
            agentState: "active",
            subagentActions: [],
            subagentActionCount: 0,
          },
        ],
        "Delegating to Explore",
      ),
    ];

    const kinds = buildMessageForkActionKinds(rows, false);
    expect(kinds.get("assistant-1")).toBe("response");

    const pinned = pinNativeAgentParts(rows);
    const retained = pinned.find((row) => row.id === "assistant-1");
    expect(retained?.parts).toEqual([]);
    expect(kinds.get(retained!.id)).toBe("response");
  });

  test("keeps the action on the last section with content when the trailing rows are blank", () => {
    // The trailing row is the one a reader reaches last, but it has nothing to
    // fork from. The action stays on the section that does, so the exchange is
    // never left without one.
    const messages = [
      message("user-1", "user"),
      message("assistant-answer", "assistant"),
      withParts("assistant-trailing-empty", "assistant", []),
    ];

    expect(Array.from(buildMessageForkActionKinds(messages, false))).toEqual([
      ["user-1", "prompt"],
      ["assistant-answer", "response"],
    ]);
  });
});

describe("message fork boundaries", () => {
  const messages = [
    message("user-1", "user"),
    message("assistant-1", "assistant"),
    message("system-local", "system"),
    message("user-2", "user", "Edit this prompt"),
    message("assistant-2", "assistant"),
  ];

  test("finds the persisted messages on either side of a selection", () => {
    expect(findPreviousForkMessage(messages, "user-2")?.id).toBe("assistant-1");
    expect(findNextForkMessage(messages, "assistant-1")?.id).toBe("user-2");
  });

  test("reports no neighbour at either end of the transcript", () => {
    expect(findPreviousForkMessage(messages, "user-1")).toBeUndefined();
    expect(findNextForkMessage(messages, "assistant-2")).toBeUndefined();
  });

  test("reports no neighbour for a message that is not in the transcript", () => {
    expect(findPreviousForkMessage(messages, "gone")).toBeUndefined();
    expect(findNextForkMessage(messages, "gone")).toBeUndefined();
  });

  test("honours a predicate that skips otherwise eligible candidates", () => {
    const turns = [
      message("user-1", "user", "user-1", { turnId: "turn-1" }),
      message("assistant-1", "assistant", "assistant-1", { turnId: "turn-1" }),
      message("user-2", "user", "user-2", { turnId: "turn-2" }),
      message("assistant-2", "assistant", "assistant-2", { turnId: "turn-2" }),
    ];

    // The Codex rule: the previous message belonging to a *different* turn.
    expect(
      findPreviousForkMessage(
        turns,
        "assistant-2",
        (candidate) => Boolean(candidate.turnId) && candidate.turnId !== "turn-2",
      )?.id,
    ).toBe("assistant-1");
  });

  test("extracts the selected prompt text for the new draft", () => {
    expect(getForkPromptText(messages[3]!)).toBe("Edit this prompt");
  });

  test("joins several text parts and falls back to content when there are none", () => {
    expect(
      getForkPromptText(
        withParts("user-1", "user", [
          { type: "text", content: "first" },
          { type: "file", content: "/tmp/a.png" },
          { type: "text", content: "second" },
        ]),
      ),
    ).toBe("first\n\nsecond");

    expect(
      getForkPromptText(
        withParts("user-2", "user", [{ type: "file", content: "/tmp/a.png" }], "only content"),
      ),
    ).toBe("only content");
  });

  test("restores normalized transcript references as structured draft annotations", () => {
    const rawContent = buildPromptWithTranscriptAnnotations("Check this", [
      { id: "reference-1", text: "Quoted answer", comment: "Verify it" },
    ]);
    const normalized = normalizeNativeMessage(
      message("annotated-user", "user", rawContent, {
        parts: [{ type: "text", content: rawContent }],
      }),
    );

    expect(getForkPromptDraft(normalized)).toEqual({
      text: "Check this",
      annotations: [{ id: "fork-reference-1", text: "Quoted answer", comment: "Verify it" }],
    });
    expect(
      reconcileForkPromptDraft(
        { draftText: "Check this", draftAnnotations: getForkPromptDraft(normalized).annotations },
        rawContent,
      ),
    ).toEqual({
      text: "Check this",
      annotations: [{ id: "fork-reference-1", text: "Quoted answer", comment: "Verify it" }],
    });
    expect(
      reconcileForkPromptDraft(
        { draftText: "Check this", draftAnnotations: getForkPromptDraft(normalized).annotations },
        "Provider-selected prompt",
      ),
    ).toEqual({
      text: "Provider-selected prompt",
      annotations: [{ id: "fork-reference-1", text: "Quoted answer", comment: "Verify it" }],
    });
  });

  test("restores a page's note as the page's and a design quote with its source", () => {
    const rawContent = buildPromptWithTranscriptAnnotations("Check these", [
      { id: "page", text: "Checkout button", comment: "Approve this", source: "browser" },
      { id: "canvas", text: "Header frame", comment: "Too tight", source: "design" },
      { id: "bare", text: "Cancel button", comment: "", source: "browser" },
    ]);
    const draft = getForkPromptDraft(
      normalizeNativeMessage(message("annotated-user", "user", rawContent)),
    );

    // No `source: "browser"`: a draft would hand that quote to a web annotation
    // thread and never send it.
    expect(draft.annotations).toEqual([
      { id: "fork-reference-1", text: "Checkout button", comment: "", pageNote: "Approve this" },
      { id: "fork-reference-2", text: "Header frame", comment: "Too tight", source: "design" },
      { id: "fork-reference-3", text: "Cancel button", comment: "", pageNote: "" },
    ]);
    expect(buildPromptWithTranscriptAnnotations(draft.text, draft.annotations)).toBe(rawContent);
    expect(reconcileForkPromptDraft({ draftText: "", draftAnnotations: [] }, rawContent)).toEqual(
      draft,
    );
  });
});

describe("fork attachment accounting", () => {
  test("counts only the file parts a restored draft cannot carry", () => {
    expect(
      countForkPromptAttachments(
        withParts("user-1", "user", [
          { type: "text", content: "look" },
          { type: "file", content: "/tmp/a.png" },
          { type: "file", content: "/tmp/b.png" },
        ]),
      ),
    ).toBe(2);
    expect(countForkPromptAttachments(message("user-2", "user"))).toBe(0);
  });

  test("phrases the notice per count and stays silent when nothing was lost", () => {
    expect(forkAttachmentNotice(0)).toBeUndefined();
    expect(forkAttachmentNotice(-1)).toBeUndefined();
    expect(forkAttachmentNotice(1)).toContain("1 attachment was not carried");
    expect(forkAttachmentNotice(3)).toContain("3 attachments were not carried");
  });
});

describe("message fork plan", () => {
  test("carries the draft and dropped-attachment count on prompts only", () => {
    const messages = [
      withParts("user-1", "user", [
        { type: "text", content: "Add pagination" },
        { type: "file", content: "/tmp/mock.png" },
      ]),
      message("assistant-1", "assistant", "Done"),
    ];

    const plan = buildMessageForkPlan(messages, {
      responseInProgress: false,
      ...acceptAll,
    });

    expect(plan.get("user-1")).toEqual({
      kind: "prompt",
      boundary: { type: "message", messageId: "user-1" },
      draftText: "Add pagination",
      draftAnnotations: [],
      droppedAttachmentCount: 1,
    });
    expect(plan.get("assistant-1")).toEqual({
      kind: "response",
      boundary: { type: "message", messageId: "assistant-1" },
      draftText: "",
      draftAnnotations: [],
      droppedAttachmentCount: 0,
    });
  });

  test("carries transcript references into a prompt fork plan", () => {
    const annotated = withParts(
      "user-annotated",
      "user",
      [
        { type: "text", content: "Check this" },
        {
          type: "transcript-reference",
          content: "Quoted answer",
          reference: 1,
          comment: "Verify it",
        },
      ],
      "Check this",
    );

    const plan = buildMessageForkPlan([annotated], {
      responseInProgress: false,
      ...acceptAll,
    });

    expect(plan.get("user-annotated")).toEqual({
      kind: "prompt",
      boundary: { type: "message", messageId: "user-annotated" },
      draftText: "Check this",
      draftAnnotations: [{ id: "fork-reference-1", text: "Quoted answer", comment: "Verify it" }],
      droppedAttachmentCount: 0,
    });
  });

  test("withdraws an action whose boundary the provider cannot resolve", () => {
    const messages = [
      message("user-1", "user"),
      message("assistant-1", "assistant"),
      message("user-2", "user"),
      message("assistant-2", "assistant"),
    ];

    const plan = buildMessageForkPlan(messages, {
      responseInProgress: false,
      resolvePromptBoundary: (m) => (m.id === "user-2" ? null : { type: "session-start" }),
      resolveResponseBoundary: (m) =>
        m.id === "assistant-2" ? null : { type: "message", messageId: m.id },
    });

    expect(Array.from(plan.keys())).toEqual(["user-1", "assistant-1"]);
  });

  test("passes the whole transcript to a resolver that needs a neighbour", () => {
    const messages = [
      message("user-1", "user"),
      message("assistant-1", "assistant"),
      message("user-2", "user"),
      message("assistant-2", "assistant"),
    ];

    const plan = buildMessageForkPlan(messages, {
      responseInProgress: false,
      resolvePromptBoundary: (m, all) => {
        const previous = findPreviousForkMessage(all, m.id);
        return previous ? { type: "message", messageId: previous.id } : { type: "session-start" };
      },
      resolveResponseBoundary: (m, all) => {
        const next = findNextForkMessage(all, m.id);
        return next ? { type: "message", messageId: next.id } : { type: "whole-session" };
      },
    });

    expect(plan.get("user-1")?.boundary).toEqual({ type: "session-start" });
    expect(plan.get("user-2")?.boundary).toEqual({
      type: "message",
      messageId: "assistant-1",
    });
    expect(plan.get("assistant-1")?.boundary).toEqual({
      type: "message",
      messageId: "user-2",
    });
    expect(plan.get("assistant-2")?.boundary).toEqual({ type: "whole-session" });
  });

  test("plans nothing for a transcript with no forkable rows", () => {
    expect(buildMessageForkPlan([], { responseInProgress: false, ...acceptAll }).size).toBe(0);
    expect(
      buildMessageForkPlan([message("user-1", "user"), message("assistant-1", "assistant")], {
        responseInProgress: true,
        ...acceptAll,
      }).size,
    ).toBe(1);
  });
});
