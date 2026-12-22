/**
 * Derived transcript rows keep their object while their source and inputs do
 * not change (efficiency plan item 2004, U-1). Each case runs two updates that
 * change only the last row and checks every earlier derived row is the same
 * object; a replaced source row must still produce a new one.
 */
import { describe, expect, test } from "bun:test";
import { type AgentMailMessage } from "@orkestrator/protocol/agent-mail";
import { renderAgentMailCarrier } from "@orkestrator/protocol/agent-mail-carrier";
import { renderGoalCarrier } from "@orkestrator/protocol/native-agent-goal";
import { renderSuborkRequestCarrier } from "@orkestrator/protocol/suborks";
import type { ArtifactPublicationView } from "@orkestrator/protocol/transcript-artifact-commands";
import type { ClaudeBackgroundTask } from "@/lib/claude-types";
import {
  ArtifactPublicationPlacements,
  mergeArtifactPublications,
} from "./artifact-publication-merge";
import { presentPeerMailRows } from "./client-only-messages";
import { createGoalTurnNativeMessage } from "./goal-messages";
import { pinNativeAgentParts } from "./native-agent-pinning";
import {
  applyClaudeBackgroundTaskStates,
  collectRenderedBackgroundTaskIds,
  normalizeNativeMessages,
} from "./native-message-adapters";
import type { NativeMessage } from "./native-message-types";
import { DerivedRowCache, shareEqual, TranscriptRowIdentity } from "./row-identity";
import { withSuborkRequestText } from "./subork-messages";

const AT = "2026-12-05T10:00:00.000Z";
const LATER = "2026-12-05T10:05:00.000Z";

function user(id: string, content: string): NativeMessage {
  return { id, role: "user", content, createdAt: AT, parts: [{ type: "text", content }] };
}

function live(text: string): NativeMessage {
  return {
    id: "live",
    role: "assistant",
    content: text,
    createdAt: LATER,
    parts: [{ type: "text", content: text }],
  };
}

function mail(id: string): string {
  return renderAgentMailCarrier({
    version: 1,
    id,
    threadId: id,
    requestId: `request-${id}`,
    createdAt: AT,
    from: {
      kind: "node",
      nodeId: "node-1",
      nodeName: "mini",
      role: "coordinator",
      projectId: "project-1",
      environmentId: "coordinator:c:v",
      tabId: "coordinator-tab",
      title: "Project coordinator",
    },
    toEnvironmentId: "env-1",
    toTabId: "tab-1",
    toIncarnationId: "incarnation-1",
    subject: "Scope change",
    body: "Please also cover the parser.",
    bodyBytes: 29,
    trust: "same-project",
    injectDepth: 0,
    threadDepth: 0,
    placement: "injected",
    revision: 1,
  } satisfies AgentMailMessage);
}

/** Every row but the last of each update is the same object in both. */
function expectSettledRowsKept(first: readonly NativeMessage[], second: readonly NativeMessage[]) {
  expect(second.length).toBe(first.length);
  for (let index = 0; index < first.length - 1; index++) {
    expect(second[index]).toBe(first[index]!);
  }
  expect(second.at(-1)).not.toBe(first.at(-1)!);
}

describe("shareEqual", () => {
  test("returns the previous value when equal, sharing equal subtrees otherwise", () => {
    const previous = { a: [1, { b: "x" }], c: { d: 1 } };
    expect(shareEqual(previous, structuredClone(previous))).toBe(previous);
    const next = { a: [1, { b: "x" }], c: { d: 2 } };
    const shared = shareEqual(previous, next);
    expect(shared).not.toBe(previous);
    expect(shared.a).toBe(previous.a);
    expect(shared.c).toEqual({ d: 2 });
  });

  test("an added or removed key is a change", () => {
    const previous: Record<string, unknown> = { a: 1 };
    expect(shareEqual(previous, { a: 1, b: undefined })).not.toBe(previous);
    // Nothing to share: the new value comes back as it was.
    expect(shareEqual({ a: 1, b: 2 } as Record<string, unknown>, previous)).toBe(previous);
    const next = { a: 2 };
    expect(shareEqual({ a: 1 }, next)).toBe(next);
  });

  test("partially shared JSON preserves its own __proto__ key and prototype", () => {
    const previous = JSON.parse('{"__proto__":{"value":1},"retained":{"a":1}}');
    const next = JSON.parse('{"__proto__":{"value":2},"retained":{"a":1}}');
    const shared = shareEqual(previous, next);
    expect(shared.retained).toBe(previous.retained);
    expect(Object.keys(shared)).toEqual(Object.keys(next));
    expect(Object.getPrototypeOf(shared)).toBe(Object.getPrototypeOf(next));
    expect(JSON.stringify(shared)).toBe(JSON.stringify(next));

    Object.setPrototypeOf(next, null);
    const withoutPrototype = shareEqual(shared, next);
    expect(Object.getPrototypeOf(withoutPrototype)).toBeNull();
    expect(JSON.stringify(withoutPrototype)).toBe(JSON.stringify(next));
  });

  test("class instances and functions compare by identity", () => {
    const fn = () => 1;
    expect(shareEqual({ fn }, { fn: () => 1 }).fn).not.toBe(fn);
    const date = new Date(0);
    const previous = { date };
    expect(shareEqual(previous, { date: new Date(0) })).not.toBe(previous);
  });
});

describe("DerivedRowCache", () => {
  test("keeps one entry per source and slot, and misses for a new source", () => {
    const cache = new DerivedRowCache<{ value: number }>();
    const source = {};
    const first = cache.keep(source, { value: 1 });
    expect(cache.keep(source, { value: 1 })).toBe(first);
    expect(cache.keep(source, { value: 1 }, "other")).not.toBe(first);
    expect(cache.keep({}, { value: 1 })).not.toBe(first);
    const changed = cache.keep(source, { value: 2 });
    expect(changed).toEqual({ value: 2 });
    expect(cache.keep(source, { value: 2 })).toBe(changed);
  });
});

describe("TranscriptRowIdentity", () => {
  test("keeps each equal row and the array when nothing changed", () => {
    const identity = new TranscriptRowIdentity<NativeMessage>();
    const first = identity.stabilize([user("a", "A"), live("one")]);
    const again = identity.stabilize([user("a", "A"), live("one")]);
    expect(again).toBe(first);
    const next = identity.stabilize([user("a", "A"), live("one two")]);
    expectSettledRowsKept(first, next);
  });

  test("a revised row with new content is a new object", () => {
    const identity = new TranscriptRowIdentity<NativeMessage>();
    const [first] = identity.stabilize([user("a", "A")]);
    const [revised] = identity.stabilize([user("a", "A, revised")]);
    expect(revised).not.toBe(first!);
    expect(revised!.content).toBe("A, revised");
  });
});

describe("derived row identity across updates that change only the live row", () => {
  test("peer mail tiles", () => {
    const carrier = user("mail-row", `${mail("mail-1")}`);
    const present = (tail: NativeMessage) => presentPeerMailRows([carrier, tail]);
    const first = present(live("one"));
    expect(first[0]!.id).toContain("mail-1");
    expectSettledRowsKept(first, present(live("one two")));
  });

  test("goal turn tiles", () => {
    const source = user(
      "goal-row",
      renderGoalCarrier({
        goalId: "goal-1",
        objective: "Make the build green",
        status: "active",
        providerSessionId: "p",
        iterations: 1,
        maxIterations: 5,
        noProgressStreak: 0,
        setAt: AT,
        updatedAt: AT,
      }),
    );
    const first = createGoalTurnNativeMessage(source);
    expect(first?.goalTurn).toBeDefined();
    expect(createGoalTurnNativeMessage(source)).toBe(first);
    // A replaced source row (a revised copy) is presented afresh.
    expect(createGoalTurnNativeMessage({ ...source })).not.toBe(first);
  });

  test("/subork request rows", () => {
    const source = user("subork-row", renderSuborkRequestCarrier("check the parser"));
    const first = withSuborkRequestText(source);
    expect(first.content).toBe("/subork check the parser");
    expect(withSuborkRequestText(source)).toBe(first);
    expect(withSuborkRequestText({ ...source })).not.toBe(first);
  });

  test("rows decorated with background tasks and the pinned cards lifted from them", () => {
    const launch: NativeMessage = {
      id: "launch",
      role: "assistant",
      content: "",
      createdAt: AT,
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "Task",
          toolUseId: "toolu-1",
          toolArgs: { description: "Review" },
          toolState: "success",
          createdAt: AT,
        },
      ],
    };
    const prompt = user("prompt", "Now summarise");
    const tasks = (): Record<string, ClaudeBackgroundTask> => ({
      "task-1": {
        id: "task-1",
        toolUseId: "toolu-1",
        status: "completed",
        startedAt: Date.parse(AT),
        endedAt: Date.parse(AT) + 1_000,
      },
    });
    const derive = (tail: NativeMessage) => {
      // The snapshot is decoded afresh each time, as a state poll does.
      const decorated = applyClaudeBackgroundTaskStates([launch, prompt, tail], tasks());
      const display = normalizeNativeMessages(decorated);
      return { decorated, pinned: pinNativeAgentParts(display) };
    };
    const first = derive(live("one"));
    const second = derive(live("one two"));
    expect(second.decorated[0]).toBe(first.decorated[0]!);
    expect(second.decorated[0]).not.toBe(launch);
    expectSettledRowsKept(first.pinned, second.pinned);
    expect(first.pinned.some((row) => row.id.endsWith(":settled-agents"))).toBe(true);
  });

  test("rows carrying merged artifacts, and standalone publication rows", () => {
    const ref = (id: string) => ({
      schemaVersion: 1 as const,
      artifactId: `art_${id}`,
      revision: 1,
      publicationId: `pub_${id}`,
      kind: "chart" as const,
      title: id,
      summary: "Synthetic",
      provenance: { backendId: "backend-1", origin: "agent" as const },
    });
    const publication = (id: string, toolCallId?: string): ArtifactPublicationView =>
      ({
        ref: ref(id),
        publishedAt: AT,
        conversationSequence: id === "a" ? 1 : 2,
        kind: "chart",
        receipt: {
          receiptId: "rcpt_x",
          completedAt: AT,
          profile: null,
          captures: [],
          semantics: "not-assessed",
        },
        source: { sha256: "a", byteLength: 1, effectiveSha256: "a" },
        availability: "available",
        ...(toolCallId ? { anchor: { toolCallId } } : {}),
      }) as ArtifactPublicationView;
    const call: NativeMessage = {
      id: "call",
      role: "assistant",
      content: "",
      createdAt: AT,
      parts: [
        {
          type: "tool-invocation",
          content: "",
          toolName: "mcp__orkestrator__publish_artifact",
          toolState: "success",
          toolArgs: { artifactId: "art_a", expectedRevision: 1 },
        },
      ],
    };
    const placements = new ArtifactPublicationPlacements();
    // The tab's last pass: a standalone publication row is built from a ledger
    // object decoded afresh by each read, so it has no stable source row.
    const identity = new TranscriptRowIdentity<NativeMessage>();
    const derive = (tail: NativeMessage) =>
      identity.stabilize(
        placements.stabilize(
          mergeArtifactPublications([call, tail], [publication("a"), publication("b")], {
            canLoadEarlier: false,
          }),
        ),
      );
    const first = derive(live("one"));
    const merged = first[0]!;
    const second = derive(live("one two"));
    expect(merged.parts.some((part) => part.type === "artifact")).toBe(true);
    // The row the anchored card was merged into is kept by the merge itself.
    expect(
      mergeArtifactPublications([call, live("x")], [publication("a")], {
        canLoadEarlier: false,
      })[0],
    ).toBe(merged);
    const settledIds = first.filter((row) => row.id !== "live").map((row) => row.id);
    for (const id of settledIds) {
      expect(second.find((row) => row.id === id)).toBe(first.find((row) => row.id === id)!);
    }
  });
});

describe("transcript scans shared across one update (U-7)", () => {
  test("the rendered background-task ids are read once per transcript array", () => {
    const rows = [user("a", "A")];
    expect(collectRenderedBackgroundTaskIds(rows)).toBe(collectRenderedBackgroundTaskIds(rows));
    expect(collectRenderedBackgroundTaskIds([...rows])).not.toBe(
      collectRenderedBackgroundTaskIds(rows),
    );
  });
});
