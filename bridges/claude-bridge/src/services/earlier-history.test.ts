/**
 * History from before a hydrated transcript's first row, read through the
 * real Agent SDK from rollouts written the way the CLI writes them.
 *
 * `earlier-history.ts` hands the SDK a stretch of the rollout through its
 * alpha `sessionStore` option and relies on two things the SDK does not
 * document: a store-backed read follows the newest leaf, and the first record
 * of a chain that begins at a compaction is that compaction's boundary. Both are pinned here against the pinned SDK.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { captureLogs, type LogCapture } from "@orkestrator/protocol/testing/log-capture";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import {
  bridgeTranscriptDetailRouteBodyWithEarlier,
  bridgeTranscriptOutputRouteBodyWithEarlier,
  bridgeTranscriptPageRouteBodyWithEarlier,
  bridgeTranscriptRouteBody,
  type BridgeTranscriptSource,
} from "@orkestrator/protocol/node/bridge-transcript-routes";
import { BRIDGE_EARLIER_BLOCKS_MAX } from "@orkestrator/protocol/node/bridge-transcript-summary";
import { registerSessionTranscriptRoutes } from "../routes/session-transcript.js";
import type { NormalizedMessage, SessionState } from "../types/index.js";
import { claudeHomeOverrideForTesting, setClaudeHomeForTesting } from "./claude-home.js";
import {
  EARLIER_BLOCK_CACHE_MAX_BLOCKS,
  EARLIER_BLOCK_CACHE_MAX_BYTES,
  EARLIER_WINDOW_MAX_BYTES,
  earlierHistoryCacheForTesting,
  earlierHistoryFor,
  earlierIndexBytesForTesting,
  noteHydratedTranscriptStart,
  resetEarlierHistoryForTesting,
} from "./earlier-history.js";
import { sessions } from "./session-manager-core.js";
import { readPersistedSessionMessages } from "./session-manager-persistence.js";
import { resetTranscriptEpoch } from "./transcript-revision.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = any;

let root: string;
let workspace: string;
let logs: LogCapture;
const saved: { configDir?: string; cwd?: string; home: string | null } = { home: null };

beforeEach(async () => {
  logs = captureLogs();
  root = await mkdtemp(join(tmpdir(), "claude-earlier-history-"));
  workspace = join(root, "workspace");
  saved.configDir = process.env.CLAUDE_CONFIG_DIR;
  saved.cwd = process.env.CWD;
  saved.home = claudeHomeOverrideForTesting();
  // The SDK and the bridge both find the rollout under this directory, and no
  // bridge-owned file (journals, preferences) is read from the real home.
  process.env.CLAUDE_CONFIG_DIR = root;
  process.env.CWD = workspace;
  setClaudeHomeForTesting(root);
  resetEarlierHistoryForTesting();
});

afterEach(async () => {
  logs.restore();
  if (saved.configDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = saved.configDir;
  if (saved.cwd === undefined) delete process.env.CWD;
  else process.env.CWD = saved.cwd;
  setClaudeHomeForTesting(saved.home);
  resetEarlierHistoryForTesting();
  await rm(root, { recursive: true, force: true });
});

/** Builds a rollout row by row, each row the child of the one before it. */
class Rollout {
  readonly sessionId = randomUUID();
  readonly rows: Record<string, unknown>[] = [];
  parent: string | null = null;
  private clock = Date.parse("2026-11-01T00:00:00.000Z");

  private base() {
    this.clock += 1000;
    return {
      sessionId: this.sessionId,
      cwd: workspace,
      isSidechain: false,
      userType: "external",
      version: "2.1.0",
      timestamp: new Date(this.clock).toISOString(),
    };
  }

  private push(row: Record<string, unknown>): string {
    const uuid = randomUUID();
    this.rows.push({ ...this.base(), ...row, uuid });
    this.parent = uuid;
    return uuid;
  }

  user(text: string, parent: string | null = this.parent): string {
    return this.push({
      type: "user",
      parentUuid: parent,
      message: { role: "user", content: [{ type: "text", text }] },
    });
  }

  assistant(content: unknown[]): string {
    return this.push({
      type: "assistant",
      parentUuid: this.parent,
      message: { id: `msg_${randomUUID()}`, role: "assistant", model: "claude-test", content },
    });
  }

  /** One prompt and its answer. */
  turn(label: string): void {
    this.user(`${label} question`);
    this.assistant([{ type: "text", text: `${label} answer` }]);
  }

  toolResult(toolUseId: string, output: string): string {
    return this.push({
      type: "user",
      parentUuid: this.parent,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: toolUseId, content: output }],
      },
    });
  }

  /** A compaction: the parentless boundary, then the summary the model resumes from. */
  compact(compactMetadata: Record<string, unknown> = {}): { boundary: string; summary: string } {
    const logicalParentUuid = this.parent;
    const boundary = this.push({
      type: "system",
      subtype: "compact_boundary",
      parentUuid: null,
      logicalParentUuid,
      content: "Conversation compacted",
      isMeta: false,
      level: "info",
      compactMetadata: { trigger: "auto", preTokens: 1000, ...compactMetadata },
    });
    const summary = this.push({
      type: "user",
      parentUuid: boundary,
      isCompactSummary: true,
      isVisibleInTranscriptOnly: true,
      message: { role: "user", content: "This session is being continued." },
    });
    return { boundary, summary };
  }

  /**
   * A compaction in the middle of a turn, as the real CLI (2.1.354) writes it
   * when hooks run around tool calls. The kept messages list the hooks'
   * outcomes, which are never recorded, and the logical parent is the last of
   * them. `kept` names the recorded messages carried over, oldest first.
   */
  compactMidTurn(kept: string[]): void {
    const { boundary, summary } = this.compact();
    const row = this.rows.find((entry) => entry.uuid === boundary)!;
    const allUuids = kept.flatMap((uuid) => [uuid, randomUUID()]);
    row.logicalParentUuid = allUuids.at(-1) ?? randomUUID();
    Object.assign(row.compactMetadata as Record<string, unknown>, {
      preservedSegment: { headUuid: kept[0], anchorUuid: summary, tailUuid: kept.at(-1) },
      preservedMessages: { anchorUuid: summary, uuids: kept, allUuids },
    });
    // The turn goes on from the messages it kept.
    this.parent = kept.at(-1) ?? summary;
  }

  /** A branch the user rewound from: written last, and not where the conversation went on. */
  abandon(from: string | null): void {
    const resume = this.parent;
    this.user("abandoned question", from);
    this.assistant([{ type: "text", text: "abandoned answer" }]);
    this.parent = resume;
  }

  /** One tool call and its result; their ids. */
  tool(id: string): string[] {
    const call = this.assistant([
      { type: "tool_use", id, name: "Bash", input: { command: `echo ${id}` } },
    ]);
    return [call, this.toolResult(id, `${id} output`)];
  }

  async write(): Promise<string> {
    const project = join(root, "projects", workspace.replace(/[^a-zA-Z0-9]/g, "-"));
    await mkdir(project, { recursive: true });
    const path = join(project, `${this.sessionId}.jsonl`);
    await writeFile(path, this.rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    return path;
  }
}

function sessionFor(rollout: Rollout): SessionState {
  return {
    id: `session-${rollout.sessionId}`,
    sdkSessionId: rollout.sessionId,
    title: "Fixture",
    status: "idle",
    messages: [],
    persistedMessagesLoaded: false,
    createdAt: "2026-11-01T00:00:00.000Z",
    lastActivity: "2026-11-01T00:00:00.000Z",
  } as unknown as SessionState;
}

/** Hydrate a session the way both install sites do. */
async function hydrate(session: SessionState): Promise<void> {
  const read = await readPersistedSessionMessages(session);
  if (!read) throw new Error("expected a persisted transcript");
  session.messages = read.messages;
  session.persistedMessagesLoaded = true;
  resetTranscriptEpoch(session);
  noteHydratedTranscriptStart(session, read.firstRecord);
}

function sourceOf(session: SessionState): BridgeTranscriptSource<NormalizedMessage> {
  const earlier = earlierHistoryFor(session, session.transcriptEpoch!);
  return {
    messages: session.messages,
    sessionIdentity: session.id,
    generation: "generation",
    contentEpoch: `hydrated:${session.transcriptEpoch}`,
    revision: session.transcriptRevision,
    complete: true,
    ...(earlier ? { earlier } : {}),
  };
}

function queryOf(params: Record<string, string>) {
  return (name: string) => params[name];
}

function summaryOf(session: SessionState): Body {
  return bridgeTranscriptRouteBody(sourceOf(session), queryOf({ version: "2" }));
}

/** Every page before `cursor`, oldest row first, and the last page read. */
async function walk(
  session: SessionState,
  cursor: string | undefined,
  params: Record<string, string> = {},
): Promise<{ messages: Body[]; pages: Body[] }> {
  const messages: Body[] = [];
  const pages: Body[] = [];
  while (cursor) {
    const page: Body = await bridgeTranscriptPageRouteBodyWithEarlier(
      sourceOf(session),
      queryOf({ cursor, ...params }),
    );
    expect(page.status).toBe("page");
    expect(page.nextCursor).not.toBe(cursor);
    pages.push(page);
    messages.unshift(...page.messages);
    cursor = page.nextCursor;
    expect(pages.length).toBeLessThan(200);
  }
  return { messages, pages };
}

/** Why each unreadable block was, in order. */
const unreadableReasons = () =>
  logs
    .records()
    .filter((record) => record.event === "transcript.earlier-read-failed")
    .map((record) => record.fields?.reason);

const texts = (messages: Array<{ content: string }>) => messages.map((message) => message.content);

describe("earlier history of a compacted session", () => {
  test("pages back through every compaction to the first prompt, each row once", async () => {
    const rollout = new Rollout();
    rollout.turn("first");
    rollout.user("second question");
    rollout.assistant([
      { type: "text", text: "reading" },
      { type: "tool_use", id: "toolu_archived", name: "Read", input: { file_path: "/a" } },
    ]);
    rollout.toolResult("toolu_archived", "archived output\n".repeat(600));
    rollout.assistant([{ type: "text", text: "second answer" }]);
    rollout.compact();
    rollout.turn("third");
    rollout.compact();
    rollout.turn("fourth");
    await rollout.write();
    const session = sessionFor(rollout);
    await hydrate(session);

    // What hydration alone ever showed: the rows after the last compaction.
    expect(texts(session.messages)).toEqual(["fourth question", "fourth answer"]);

    const summary = summaryOf(session);
    expect(summary.value.startIndex).toBe(0);
    expect(summary.value.complete).toBe(false);
    expect(summary.value.messageWindow.truncated).toBe(true);
    expect(typeof summary.value.historyCursor).toBe("string");

    const { messages, pages } = await walk(session, summary.value.historyCursor);
    expect(texts(messages)).toEqual([
      "first question",
      "first answer",
      "second question",
      "reading",
      "second answer",
      "third question",
      "third answer",
    ]);
    expect(pages.map((page) => page.complete)).toEqual([false, true]);
    expect(new Set(messages.map((message) => message.id)).size).toBe(messages.length);

    // A body the summary deferred is still served for an archived row.
    const tool = messages
      .flatMap((message) => message.parts)
      .find((part: Body) => part.toolUseId === "toolu_archived");
    expect(tool.toolOutput).toBeUndefined();
    const locator = tool.detail.locator as string;
    const detail: Body = await bridgeTranscriptDetailRouteBodyWithEarlier(
      sourceOf(session),
      queryOf({ locator }),
    );
    expect(detail.status).toBe("ok");
    expect(detail.detail.toolOutput).toBe("archived output\n".repeat(600));
    const output: Body = await bridgeTranscriptOutputRouteBodyWithEarlier(
      sourceOf(session),
      queryOf({ locator, mode: "tail", limit: "1024" }),
    );
    expect(output.status).toBe("ok");
    expect(output.text.endsWith("archived output\n")).toBe(true);
  });

  test("a block larger than one page is walked from its end without a gap", async () => {
    const rollout = new Rollout();
    for (let turn = 0; turn < 12; turn += 1) rollout.turn(`early-${turn}`);
    rollout.compact();
    rollout.turn("latest");
    await rollout.write();
    const session = sessionFor(rollout);
    await hydrate(session);

    const { messages, pages } = await walk(session, summaryOf(session).value.historyCursor, {
      limit: "5",
    });
    expect(pages.length).toBe(5);
    expect(pages.map((page) => page.startIndex)).toEqual([19, 14, 9, 4, 0]);
    expect(texts(messages)).toEqual(
      Array.from({ length: 12 }, (_, turn) => [
        `early-${turn} question`,
        `early-${turn} answer`,
      ]).flat(),
    );
    expect(pages.at(-1).complete).toBe(true);
  });

  test("a row a compaction preserved is served once, in the newer block", async () => {
    const rollout = new Rollout();
    rollout.turn("first");
    const head = rollout.user("second question");
    const tail = rollout.assistant([{ type: "text", text: "second answer" }]);
    // The summary's uuid is not known until the boundary is written, so the
    // metadata is filled in afterwards, as one object.
    const compactMetadata: Record<string, unknown> = {};
    const { summary } = rollout.compact(compactMetadata);
    const boundaryRow = rollout.rows.find((row) => row.subtype === "compact_boundary")!;
    (boundaryRow.compactMetadata as Record<string, unknown>).preservedSegment = {
      headUuid: head,
      anchorUuid: summary,
      tailUuid: tail,
    };
    rollout.turn("third");
    await rollout.write();
    const session = sessionFor(rollout);
    await hydrate(session);

    // The preserved turn was carried past the compaction into the live chain.
    expect(texts(session.messages)).toEqual([
      "second question",
      "second answer",
      "third question",
      "third answer",
    ]);
    const { messages } = await walk(session, summaryOf(session).value.historyCursor);
    expect(texts(messages)).toEqual(["first question", "first answer"]);
  });

  test("the compaction's logical parent selects its branch over a later sibling", async () => {
    const rollout = new Rollout();
    rollout.turn("shared");
    const fork = rollout.parent;
    rollout.user("selected question", fork);
    const selected = rollout.assistant([{ type: "text", text: "selected answer" }]);
    rollout.user("abandoned question", fork);
    rollout.assistant([{ type: "text", text: "abandoned answer" }]);
    rollout.parent = selected;
    rollout.compact();
    rollout.turn("latest");
    await rollout.write();
    const session = sessionFor(rollout);
    await hydrate(session);

    const { messages, pages } = await walk(session, summaryOf(session).value.historyCursor);
    expect(texts(messages)).toEqual([
      "shared question",
      "shared answer",
      "selected question",
      "selected answer",
    ]);
    expect(pages.at(-1).complete).toBe(true);
  });

  test("three compactions can preserve the same turn even outside the initial window", async () => {
    const rollout = new Rollout();
    rollout.turn("first");
    const head = rollout.user("preserved question");
    const tail = rollout.assistant([{ type: "text", text: "preserved answer" }]);
    for (const label of ["second", "third", "latest"]) {
      const { boundary, summary } = rollout.compact();
      const row = rollout.rows.find((entry) => entry.uuid === boundary)!;
      (row.compactMetadata as Record<string, unknown>).preservedMessages = {
        anchorUuid: summary,
        uuids: [head, tail],
        allUuids: [head, tail],
      };
      rollout.turn(label);
    }
    await rollout.write();
    const session = sessionFor(rollout);
    await hydrate(session);

    const { messages, pages } = await walk(session, summaryOf(session).value.historyCursor);
    expect(texts(messages)).toEqual([
      "first question",
      "first answer",
      "second question",
      "second answer",
      "third question",
      "third answer",
    ]);
    expect(texts(session.messages)).toEqual([
      "preserved question",
      "preserved answer",
      "latest question",
      "latest answer",
    ]);
    const ids = [...messages, ...session.messages].map((row) => row.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(pages.at(-1).complete).toBe(true);
  });

  test("mid-turn compactions whose logical parent was never recorded page back to the start", async () => {
    const rollout = new Rollout();
    rollout.user("first question");
    rollout.tool("call-1");
    rollout.compactMidTurn(rollout.tool("call-2"));
    rollout.tool("call-3");
    rollout.compactMidTurn(rollout.tool("call-4"));
    rollout.tool("call-5");
    rollout.assistant([{ type: "text", text: "first answer" }]);
    const recorded = new Set(rollout.rows.map((row) => row.uuid));
    const boundaries = rollout.rows.filter((row) => row.subtype === "compact_boundary");
    expect(boundaries.map((row) => recorded.has(row.logicalParentUuid))).toEqual([false, false]);
    await rollout.write();
    const session = sessionFor(rollout);
    await hydrate(session);

    const { messages, pages } = await walk(session, summaryOf(session).value.historyCursor);
    expect(pages.at(-1).complete).toBe(true);
    const all = [...messages, ...session.messages];
    expect(all[0].content).toBe("first question");
    expect(
      all.flatMap((message) =>
        message.parts.flatMap((part: Body) => (part.toolUseId ? [part.toolUseId] : [])),
      ),
    ).toEqual(["call-1", "call-2", "call-3", "call-4", "call-5"]);
    expect(new Set(all.map((message) => message.id)).size).toBe(all.length);
    expect(unreadableReasons()).toEqual([]);
  });

  test("an unrecorded logical parent falls back to the preserved segment's tail", async () => {
    const rollout = new Rollout();
    rollout.turn("first");
    rollout.compactMidTurn(rollout.tool("call-1"));
    rollout.turn("second");
    const boundary = rollout.rows.find((row) => row.subtype === "compact_boundary")!;
    // An older boundary names only the segment it kept.
    delete (boundary.compactMetadata as Record<string, unknown>).preservedMessages;
    await rollout.write();
    const session = sessionFor(rollout);
    await hydrate(session);

    const { messages, pages } = await walk(session, summaryOf(session).value.historyCursor);
    expect(texts(messages)).toEqual(["first question", "first answer"]);
    expect(pages.at(-1).complete).toBe(true);
  });

  test("an unrecorded logical parent selects the kept branch over a later sibling", async () => {
    const rollout = new Rollout();
    rollout.user("first question");
    for (const [before, carried] of [
      ["call-1", "call-2"],
      ["call-3", "call-4"],
    ] as const) {
      const [, fork] = rollout.tool(before);
      const kept = rollout.tool(carried);
      // Newer than the kept result, so the SDK's own leaf selection picks it.
      rollout.abandon(fork!);
      rollout.compactMidTurn(kept);
    }
    rollout.assistant([{ type: "text", text: "first answer" }]);
    await rollout.write();
    const session = sessionFor(rollout);
    await hydrate(session);

    const { messages, pages } = await walk(session, summaryOf(session).value.historyCursor);
    expect(pages.at(-1).complete).toBe(true);
    const all = [...messages, ...session.messages];
    expect(texts(all).filter((text) => text.includes("abandoned"))).toEqual([]);
    expect(
      all.flatMap((message) =>
        message.parts.flatMap((part: Body) => (part.toolUseId ? [part.toolUseId] : [])),
      ),
    ).toEqual(["call-1", "call-2", "call-3", "call-4"]);
    expect(unreadableReasons()).toEqual([]);
  });

  test("an unrecorded logical parent widens the window to reach the messages kept", async () => {
    const rollout = new Rollout();
    rollout.turn("first");
    const kept = rollout.tool("call-1");
    // Compacted again and again before the turn recorded anything new. The
    // newest block's first window begins after the first of these boundaries,
    // past every message the last compaction kept.
    for (let compaction = 0; compaction < 4; compaction += 1) rollout.compactMidTurn(kept);
    rollout.turn("latest");
    await rollout.write();
    const boundaries = rollout.rows.flatMap((row, position) =>
      row.subtype === "compact_boundary" ? [position] : [],
    );
    const lastKept = rollout.rows.findIndex((row) => row.uuid === kept.at(-1));
    expect(lastKept).toBeLessThan(boundaries.at(-3)!);
    const session = sessionFor(rollout);
    await hydrate(session);

    const { messages, pages } = await walk(session, summaryOf(session).value.historyCursor);
    expect(texts(messages)).toEqual(["first question", "first answer"]);
    expect(pages.at(-1).complete).toBe(true);
    const all = [...messages, ...session.messages];
    expect(
      all.flatMap((message) =>
        message.parts.flatMap((part: Body) => (part.toolUseId ? [part.toolUseId] : [])),
      ),
    ).toEqual(["call-1"]);
    expect(new Set(all.map((message) => message.id)).size).toBe(all.length);
    expect(unreadableReasons()).toEqual([]);
  });

  test("the retained index does not grow with the messages compactions kept", async () => {
    const indexBytes = async (unrecorded: number) => {
      const rollout = new Rollout();
      rollout.turn("first");
      for (let compaction = 0; compaction < 4; compaction += 1) {
        rollout.compactMidTurn(rollout.tool(`call-${compaction}`));
      }
      rollout.turn("latest");
      for (const row of rollout.rows) {
        if (row.subtype !== "compact_boundary") continue;
        const { preservedMessages } = row.compactMetadata as {
          preservedMessages: { allUuids: string[] };
        };
        preservedMessages.allUuids.push(...Array.from({ length: unrecorded }, () => randomUUID()));
      }
      await rollout.write();
      const session = sessionFor(rollout);
      await hydrate(session);
      const { messages, pages } = await walk(session, summaryOf(session).value.historyCursor);
      expect(texts(messages).slice(0, 2)).toEqual(["first question", "first answer"]);
      expect(pages.at(-1).complete).toBe(true);
      return await earlierIndexBytesForTesting(session);
    };
    const short = await indexBytes(0);
    expect(short).toBeGreaterThan(0);
    // Four lists of 2,000 more ids are about 300 kB; only offsets may differ.
    expect((await indexBytes(2_000)) - short).toBeLessThan(200);
  });

  test("a compaction that names nothing recorded stays unavailable and says why", async () => {
    const rollout = new Rollout();
    rollout.turn("first");
    rollout.compactMidTurn([]);
    rollout.turn("second");
    await rollout.write();
    const session = sessionFor(rollout);
    await hydrate(session);

    const { messages, pages } = await walk(session, summaryOf(session).value.historyCursor);
    expect(messages).toEqual([]);
    expect(pages.at(-1).complete).toBe(false);
    expect(unreadableReasons()).toEqual(["tip-not-recorded"]);
    expect(logs.lines.join("\n")).not.toContain("question");
  });

  test("a chain that began before an abandoned compaction is read whole", async () => {
    const rollout = new Rollout();
    rollout.turn("first");
    rollout.compact();
    rollout.turn("second");
    const rewindPoint = rollout.parent;
    // A compaction and a turn the user then rewound away from.
    rollout.compact();
    rollout.turn("abandoned");
    rollout.user("third question", rewindPoint);
    rollout.assistant([{ type: "text", text: "third answer" }]);
    rollout.compact();
    rollout.turn("fourth");
    await rollout.write();
    const session = sessionFor(rollout);
    await hydrate(session);

    const { messages, pages } = await walk(session, summaryOf(session).value.historyCursor);
    expect(texts(messages)).toEqual([
      "first question",
      "first answer",
      "second question",
      "second answer",
      "third question",
      "third answer",
    ]);
    expect(pages.at(-1).complete).toBe(true);
  });

  test("a session that was never compacted has nothing earlier", async () => {
    const rollout = new Rollout();
    rollout.turn("first");
    rollout.turn("second");
    await rollout.write();
    const session = sessionFor(rollout);
    await hydrate(session);

    expect(earlierHistoryFor(session, session.transcriptEpoch!)).toBeUndefined();
    const summary = summaryOf(session);
    expect(summary.value.complete).toBe(true);
    expect(summary.value.historyCursor).toBeUndefined();
  });

  test("a later epoch ignores what an earlier hydration recorded", async () => {
    const rollout = new Rollout();
    rollout.turn("first");
    rollout.compact();
    rollout.turn("second");
    await rollout.write();
    const session = sessionFor(rollout);
    await hydrate(session);
    expect(earlierHistoryFor(session, session.transcriptEpoch!)?.available).toBe(true);

    // Eviction and a conversation reset both replace the transcript this way.
    session.messages = [];
    resetTranscriptEpoch(session);
    expect(earlierHistoryFor(session, session.transcriptEpoch!)).toBeUndefined();
  });

  test("a rollout that is gone ends paging without claiming the history is complete", async () => {
    const rollout = new Rollout();
    rollout.turn("first");
    rollout.compact();
    rollout.turn("second");
    const path = await rollout.write();
    const session = sessionFor(rollout);
    await hydrate(session);
    const cursor = summaryOf(session).value.historyCursor as string;
    await rm(path);

    const page: Body = await bridgeTranscriptPageRouteBodyWithEarlier(
      sourceOf(session),
      queryOf({ cursor }),
    );
    expect(page).toMatchObject({ status: "page", messages: [], startIndex: 0, complete: false });
    expect(page.nextCursor).toBeUndefined();
    expect(unreadableReasons()).toEqual(["rollout-not-found"]);
    await rollout.write();
    expect(
      await bridgeTranscriptPageRouteBodyWithEarlier(sourceOf(session), queryOf({ cursor })),
    ).toMatchObject({
      messages: [{ content: "first question" }, { content: "first answer" }],
      complete: true,
    });
  });

  test("a short indexed read stays incomplete and retries after the file is restored", async () => {
    const rollout = new Rollout();
    rollout.turn("first");
    rollout.compact();
    rollout.turn("second");
    rollout.compact();
    rollout.turn("third");
    const path = await rollout.write();
    const session = sessionFor(rollout);
    await hydrate(session);
    const page = await bridgeTranscriptPageRouteBodyWithEarlier(
      sourceOf(session),
      queryOf({ cursor: summaryOf(session).value.historyCursor }),
    );
    if (page.status !== "page" || !page.nextCursor) throw new Error("expected older cursor");
    const query = queryOf({ cursor: page.nextCursor });
    await truncate(path, 20);
    expect(await bridgeTranscriptPageRouteBodyWithEarlier(sourceOf(session), query)).toMatchObject({
      messages: [],
      complete: false,
    });
    expect(earlierHistoryCacheForTesting().blocks).toBe(1);
    await rollout.write();
    expect(await bridgeTranscriptPageRouteBodyWithEarlier(sourceOf(session), query)).toMatchObject({
      messages: [{ content: "first question" }, { content: "first answer" }],
      complete: true,
    });
  });

  test("the maximum reachable ordinal still reports older history", async () => {
    const rollout = new Rollout();
    for (let index = 0; index <= BRIDGE_EARLIER_BLOCKS_MAX; index += 1) {
      rollout.turn(String(index));
      rollout.compact();
    }
    rollout.turn("latest");
    await rollout.write();
    const session = sessionFor(rollout);
    await hydrate(session);
    const source = sourceOf(session);
    for (let ordinal = 1; ordinal < BRIDGE_EARLIER_BLOCKS_MAX; ordinal += 1) {
      if (!(await source.earlier!.read(ordinal))?.hasEarlier) {
        throw new Error("fixture ended before ordinal " + ordinal);
      }
    }
    const cursor =
      "bp1." +
      Buffer.from(
        JSON.stringify({
          s: BRIDGE_EARLIER_BLOCKS_MAX,
          g: source.generation,
          e: source.contentEpoch,
        }),
      ).toString("base64url");
    const last = await bridgeTranscriptPageRouteBodyWithEarlier(source, queryOf({ cursor }));
    expect(last).toMatchObject({ status: "page", complete: false });
    expect(last.status === "page" && last.nextCursor).toBeUndefined();
  });

  test("a cursor for a block no read has reached is not served", async () => {
    const rollout = new Rollout();
    rollout.turn("first");
    rollout.compact();
    rollout.turn("second");
    rollout.compact();
    rollout.turn("third");
    await rollout.write();
    const session = sessionFor(rollout);
    await hydrate(session);

    // Block 2 ends at a boundary only a read of block 1 can name.
    expect(await earlierHistoryFor(session, session.transcriptEpoch!)!.read(2)).toBeUndefined();
    expect(await earlierHistoryFor(session, session.transcriptEpoch!)!.read(0)).toBeUndefined();
    const earlier = sourceOf(session).earlier!;
    expect((await earlier.read(1))?.hasEarlier).toBe(true);
    expect((await earlier.read(2))?.hasEarlier).toBe(false);
    expect(await earlier.read(3)).toBeUndefined();
    expect(unreadableReasons()).toEqual([
      "ordinal-not-reached",
      "ordinal-out-of-range",
      "ordinal-not-reached",
    ]);
  });

  test("a rollout window wider than the parse cap stays unavailable", async () => {
    const rollout = new Rollout();
    rollout.turn("first");
    rollout.compact();
    rollout.turn("latest");
    const path = await rollout.write();
    const session = sessionFor(rollout);
    await hydrate(session);
    const rows = await readFile(path);
    // Sparse non-message lines keep both the fixture and the index scan bounded.
    const handle = await open(path, "w");
    try {
      const chunkBytes = 1024 * 1024;
      for (let end = chunkBytes; end <= EARLIER_WINDOW_MAX_BYTES; end += chunkBytes) {
        await handle.write("\n", end - 1);
      }
      await handle.write(rows, 0, rows.length, EARLIER_WINDOW_MAX_BYTES);
    } finally {
      await handle.close();
    }
    expect(await sourceOf(session).earlier!.read(1)).toBeUndefined();
    expect(unreadableReasons()).toEqual(["window-too-large"]);
    expect(earlierHistoryCacheForTesting()).toEqual({ blocks: 0, bytes: 0 });
  });

  test("normalized payloads from several sessions count against the block cache", async () => {
    const makeArchive = async (label: string, bytes: number) => {
      const rollout = new Rollout();
      rollout.turn("first");
      const head = rollout.user(label);
      const carried = rollout.assistant([{ type: "text", text: "x".repeat(bytes) }]);
      const { boundary, summary } = rollout.compact();
      (
        rollout.rows.find((row) => row.uuid === boundary)!.compactMetadata as Record<
          string,
          unknown
        >
      ).preservedMessages = { anchorUuid: summary, uuids: [head, carried] };
      rollout.turn("second");
      rollout.compact();
      rollout.turn("latest");
      const path = await rollout.write();
      const session = sessionFor(rollout);
      await hydrate(session);
      return { earlier: sourceOf(session).earlier!, path };
    };
    // The stored assistant text is retained in both content and parts, and
    // it precedes the compaction that begins the archived block.
    const first = await makeArchive("first preserved", 17 * 1024 * 1024);
    await first.earlier.read(1);
    expect(earlierHistoryCacheForTesting().bytes).toBeGreaterThan(
      EARLIER_BLOCK_CACHE_MAX_BYTES / 2,
    );
    const second = await makeArchive("second preserved", 17 * 1024 * 1024);
    await second.earlier.read(1);
    expect(earlierHistoryCacheForTesting().blocks).toBe(1);
    expect(earlierHistoryCacheForTesting().bytes).toBeLessThanOrEqual(
      EARLIER_BLOCK_CACHE_MAX_BYTES,
    );
    expect(
      (await first.earlier.read(1))?.messages.some((row) => row.content === "first preserved"),
    ).toBe(true);

    resetEarlierHistoryForTesting();
    const oversized = await makeArchive("oversized preserved", 33 * 1024 * 1024);
    expect(
      (await oversized.earlier.read(1))?.messages.some(
        (row) => row.content === "oversized preserved",
      ),
    ).toBe(true);
    expect(earlierHistoryCacheForTesting()).toEqual({ blocks: 0, bytes: 0 });
    // A second request goes to the rollout even though the first read succeeded.
    await rm(oversized.path);
    expect(await oversized.earlier.read(1)).toBeUndefined();
  });

  test("an archived launch reads its subagent sidecar and charges its restored output", async () => {
    const rollout = new Rollout();
    rollout.user("Launch work");
    const launch = "toolu_archive_agent";
    rollout.assistant([{ type: "tool_use", id: launch, name: "Agent", input: { prompt: "work" } }]);
    rollout.toolResult(launch, "finished");
    rollout.compact();
    rollout.turn("latest");
    const path = await rollout.write();
    const session = sessionFor(rollout);
    await hydrate(session);

    const sidecars = join(path.slice(0, -".jsonl".length), "subagents", "nested");
    await mkdir(sidecars, { recursive: true });
    const child = new Rollout();
    const payload = "child output ".repeat(500);
    child.user("work");
    child.assistant([{ type: "tool_use", id: "toolu_child_read", name: "Read", input: {} }]);
    child.toolResult("toolu_child_read", payload);
    await writeFile(
      join(sidecars, "agent-worker.jsonl"),
      child.rows.map((row) => JSON.stringify({ ...row, sessionId: rollout.sessionId })).join("\n") +
        "\n",
    );
    await writeFile(
      join(sidecars, "agent-worker.meta.json"),
      JSON.stringify({ toolUseId: launch }),
    );
    const block = await sourceOf(session).earlier!.read(1);
    expect(block?.messages.flatMap((row) => row.parts)).toContainEqual(
      expect.objectContaining({
        toolUseId: "toolu_child_read",
        parentTaskUseId: launch,
        toolOutput: payload,
      }),
    );
    expect(earlierHistoryCacheForTesting().bytes).toBeGreaterThan(payload.length);
  });

  test("the block cache stays within its bound and evicted blocks are read again", async () => {
    const rollout = new Rollout();
    const compactions = EARLIER_BLOCK_CACHE_MAX_BLOCKS + 4;
    for (let segment = 0; segment < compactions; segment += 1) {
      rollout.turn(`segment-${segment}`);
      rollout.compact();
    }
    rollout.turn("latest");
    await rollout.write();
    const session = sessionFor(rollout);
    await hydrate(session);
    const expected = Array.from({ length: compactions }, (_, segment) => [
      `segment-${segment} question`,
      `segment-${segment} answer`,
    ]).flat();

    const cursor = summaryOf(session).value.historyCursor as string;
    expect(texts((await walk(session, cursor)).messages)).toEqual(expected);
    expect(earlierHistoryCacheForTesting().blocks).toBeLessThanOrEqual(
      EARLIER_BLOCK_CACHE_MAX_BLOCKS,
    );
    // The newest blocks were evicted on the way back; the same cursor still
    // walks the whole history.
    expect(texts((await walk(session, cursor)).messages)).toEqual(expected);
    expect(earlierHistoryCacheForTesting().blocks).toBeLessThanOrEqual(
      EARLIER_BLOCK_CACHE_MAX_BLOCKS,
    );
  });
});

describe("GET /session/:id/transcript routes of a compacted session", () => {
  test("a hydrated session pages past its last compaction and serves archived details", async () => {
    const rollout = new Rollout();
    rollout.user("first question");
    rollout.assistant([
      { type: "tool_use", id: "toolu_route", name: "Read", input: { file_path: "/a" } },
    ]);
    rollout.toolResult("toolu_route", "route output\n".repeat(600));
    rollout.assistant([{ type: "text", text: "first answer" }]);
    rollout.compact();
    rollout.turn("second");
    await rollout.write();
    const session = sessionFor(rollout);
    sessions.set(session.id, session);
    try {
      const app = new Hono();
      const routes = new Hono();
      registerSessionTranscriptRoutes(routes, "generation", async () => ({ ok: true }));
      app.route("/session", routes);
      const read = async (path: string): Promise<Body> => {
        const response = await app.request(`/session/${session.id}/${path}`);
        expect(response.status).toBe(200);
        return response.json();
      };

      // The first read answers the unloaded preview and starts hydration.
      let summary: Body = await read("transcript?version=2");
      for (let attempt = 0; summary.value.freshness !== "current" && attempt < 200; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        summary = await read("transcript?version=2");
      }
      expect(texts(summary.value.messages)).toEqual(["second question", "second answer"]);
      expect(summary.value.complete).toBe(false);

      const idleClock = Date.parse("2026-11-01T00:00:00.000Z");
      session.lastAccessedAt = idleClock;
      const page: Body = await read(
        `transcript/page?${new URLSearchParams({ cursor: summary.value.historyCursor })}`,
      );
      expect(page.status).toBe("page");
      expect(page.complete).toBe(true);
      expect(page.nextCursor).toBeUndefined();
      expect(texts(page.messages)).toEqual(["first question", "", "first answer"]);

      const locator = page.messages[1].parts[0].detail.locator as string;
      const detail: Body = await read(`transcript/detail?${new URLSearchParams({ locator })}`);
      expect(detail.status).toBe("ok");
      expect(detail.detail.toolOutput).toBe("route output\n".repeat(600));
      const output: Body = await read(
        `transcript/output?${new URLSearchParams({ locator, mode: "tail", limit: "1024" })}`,
      );
      expect(output.status).toBe("ok");

      expect(session.lastAccessedAt).toBe(idleClock);
      // Reading earlier history changed nothing about the session itself.
      expect(texts(session.messages)).toEqual(["second question", "second answer"]);
      const unchanged: Body = await read(
        `transcript?${new URLSearchParams({ version: "2", knownToken: summary.token })}`,
      );
      expect(unchanged.status).toBe("unchanged");
    } finally {
      sessions.delete(session.id);
    }
  });
});
