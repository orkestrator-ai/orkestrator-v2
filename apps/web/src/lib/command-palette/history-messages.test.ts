import { describe, expect, spyOn, test } from "bun:test";
import { formatDirectoryReference } from "@orkestrator/protocol/mention-references";
import {
  createMessageHistoryProvider,
  MESSAGE_TEXT_LIMIT,
  messageSnippet,
  type MessageHistorySource,
} from "./history-messages";

function source(
  tabId: string,
  messages: readonly unknown[] | null,
  environmentId = "e-1",
): MessageHistorySource {
  return {
    environmentId,
    environmentName: "checkout",
    projectId: "p",
    projectName: "orkestrator-v2",
    tabId,
    tabTitle: `Tab ${tabId}`,
    messages: () => messages,
  };
}

function message(id: string, content: string, role = "assistant") {
  return { id, role, content, parts: [], createdAt: "2026-11-19T00:00:00Z" };
}

describe("message History source", () => {
  test("an empty query searches no message text", async () => {
    let read = 0;
    const provider = createMessageHistoryProvider({
      machine: () => null,
      sources: () => [
        {
          ...source("t1", []),
          messages: () => {
            read += 1;
            return [message("m1", "anything")];
          },
        },
      ],
    });
    const answer = await provider.search("  ", new AbortController().signal);
    expect(answer).toEqual({ rows: [], partial: false });
    expect(read).toBe(0);
  });

  test("matches every token, newest first, and opens a stable message destination", async () => {
    const provider = createMessageHistoryProvider({
      machine: () => null,
      sources: () => [
        source("t1", [
          message("m1", "Release notes drafted", "user"),
          message("m2", "The release build failed on arm64"),
          message("system-1", "release build notice", "system"),
          message("error-1", "release build error"),
        ]),
        source("t2", null),
      ],
    });
    const answer = await provider.search("release BUILD", new AbortController().signal);
    expect(answer.rows.map((row) => row.messageId)).toEqual(["m2"]);
    expect(answer.rows[0]).toMatchObject({
      source: "message",
      rowId: "history-message:this:e-1:t1:m2",
      tabId: "t1",
      kind: "Agent reply",
      title: "Tab t1",
    });
    const user = await provider.search("notes", new AbortController().signal);
    expect(user.rows[0]?.kind).toBe("Your message");
  });

  test("is bounded per tab, in results and in messages read", async () => {
    const many = Array.from({ length: 10 }, (_, index) => message(`m${index}`, `deploy ${index}`));
    const provider = createMessageHistoryProvider({
      machine: () => null,
      sources: () => [source("t1", many), source("t2", many, "e-2"), source("t3", many, "e-3")],
      resultLimit: 5,
      scanLimit: 25,
    });
    const answer = await provider.search("deploy", new AbortController().signal);
    // Three per tab at most, newest first, five overall.
    expect(answer.rows.map((row) => `${row.tabId}:${row.messageId}`)).toEqual([
      "t1:m9",
      "t1:m8",
      "t1:m7",
      "t2:m9",
      "t2:m8",
    ]);
    expect(answer.partial).toBe(true);

    const scanned = createMessageHistoryProvider({
      machine: () => null,
      sources: () => [source("t1", many)],
      scanLimit: 4,
    });
    const limited = await scanned.search("nothing-matches", new AbortController().signal);
    expect(limited).toEqual({ rows: [], partial: true });
  });

  test("an aborted search rejects", async () => {
    const controller = new AbortController();
    controller.abort();
    const provider = createMessageHistoryProvider({
      machine: () => null,
      sources: () => [source("t1", [message("m1", "hello")])],
    });
    await expect(provider.search("hello", controller.signal)).rejects.toHaveProperty(
      "name",
      "AbortError",
    );
  });

  test("searches and quotes a sent mention as the user typed it", async () => {
    const reference = formatDirectoryReference(
      "project",
      { projectKey: "github.com/org/app", nodeIds: ["bk_node_0"] },
      { name: "org/app", machines: ["Studio"] },
    );
    const provider = createMessageHistoryProvider({
      machine: () => null,
      // The reference crosses the searched length; the mention does not.
      sources: () => [
        source("t1", [
          message("m1", `Can you ask ${reference} to rename tabs?`, "user"),
          message("m2", `${"a ".repeat(3_950)}${reference} crossing`, "user"),
        ]),
      ],
    });
    const search = async (query: string) =>
      (await provider.search(query, new AbortController().signal)).rows;
    expect((await search("rename")).map((row) => row.snippet)).toEqual([
      "Can you ask @org/app to rename tabs?",
    ]);
    expect((await search("crossing")).map((row) => row.messageId)).toEqual(["m2"]);
    expect(await search("identity")).toEqual([]);
    expect(await search("bk_node_0")).toEqual([]);
  });

  test("a handed-over test list is found by its entries and quoted without JSON", async () => {
    const list = JSON.stringify({
      tests: [{ kind: "file", target: "src/cart.test.ts", reason: "Covers the cart" }],
      checks: ["bun run lint"],
      testFilesCommand: null,
      notCovered: [],
    });
    const provider = createMessageHistoryProvider({
      machine: () => null,
      sources: () => [
        source("t1", [
          message("m1", `Fixed the cart total.\n\n\`\`\`orkestrator-test-list\n${list}\n\`\`\``),
        ]),
      ],
    });
    const { rows } = await provider.search("cart.test.ts", new AbortController().signal);
    expect(rows.map((row) => row.snippet)).toEqual([
      "Fixed the cart total. src/cart.test.ts Covers the cart bun run lint",
    ]);
  });

  test("a list past the text limit is never read, and one that crosses it is only named", async () => {
    const list = (target: string) =>
      `\`\`\`orkestrator-test-list\n${JSON.stringify({
        tests: Array.from({ length: 300 }, (_, index) => ({
          kind: "file",
          target: `src/${target}-${index}.test.ts`,
          reason: "Covers the cart",
        })),
        checks: [],
        notCovered: [],
      })}\n\`\`\``;
    const provider = createMessageHistoryProvider({
      machine: () => null,
      sources: () => [
        source("t1", [
          message("m1", `Fixed crossing.\n\n${list("crossing")}`),
          message("m2", `Fixed beyond. ${"x".repeat(MESSAGE_TEXT_LIMIT)}\n\n${list("beyond")}`),
          message("m3", 'Broken.\n\n```orkestrator-test-list\n{"tests":[]}\n```'),
        ]),
      ],
    });
    const find = async (query: string) =>
      (await provider.search(query, new AbortController().signal)).rows.map((row) => row.snippet);
    const parse = spyOn(JSON, "parse");
    try {
      expect(await find("fixed crossing")).toEqual(["Fixed crossing. [Test list]…"]);
      expect(await find("crossing-0.test.ts")).toEqual([]);
      expect(await find("beyond-0.test.ts")).toEqual([]);
      expect(parse.mock.calls.filter(([text]) => text.length > MESSAGE_TEXT_LIMIT)).toEqual([]);
    } finally {
      parse.mockRestore();
    }
    expect(await find("broken")).toEqual(["Broken. [Test list could not be read]"]);
  });

  test("an excerpt is one line around the match", () => {
    const content = `${"a ".repeat(60)}needle\n\nin the\n haystack ${"b ".repeat(60)}`;
    const snippet = messageSnippet(content, "needle");
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
    expect(snippet).toContain("needle");
    expect(snippet).not.toContain("\n");
    expect(snippet).toContain("needle in the haystack");
    expect(messageSnippet("short needle", "needle")).toBe("short needle");
  });
});
