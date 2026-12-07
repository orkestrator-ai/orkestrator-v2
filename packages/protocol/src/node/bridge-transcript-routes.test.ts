import { describe, expect, test } from "bun:test";
import {
  bridgeTranscriptDetailRouteBody,
  bridgeTranscriptDetailRouteBodyWithEarlier,
  bridgeTranscriptOutputRouteBodyWithEarlier,
  bridgeTranscriptPageRouteBody,
  bridgeTranscriptPageRouteBodyWithEarlier,
  bridgeTranscriptRouteBody,
  type BridgeTranscriptSource,
} from "./bridge-transcript-routes.js";
import { bridgeTranscriptUpdate } from "./progressive-transcript.js";

interface Message {
  id: string;
  role: "assistant";
  content: string;
  parts: Array<Record<string, unknown>>;
  createdAt: string;
}

function message(id: string, parts: Array<Record<string, unknown>> = []): Message {
  return { id, role: "assistant", content: id, parts, createdAt: "2026-09-27T00:00:00.000Z" };
}

function query(values: Record<string, string>) {
  const params = new URLSearchParams(values);
  return (name: string) => params.get(name);
}

const source: BridgeTranscriptSource<Message> = {
  messages: Array.from({ length: 150 }, (_, index) =>
    message(`m${index}`, [
      {
        type: "tool-invocation",
        content: "Read",
        toolUseId: `t${index}`,
        toolOutput: index === 149 ? "o".repeat(8 * 1024) : "small",
      },
    ]),
  ),
  sessionIdentity: "session-1",
  generation: "g1",
  contentEpoch: 4,
  revision: 9,
  complete: true,
};

describe("bridge transcript route bodies", () => {
  test("an absent or v1 version keeps the v1 envelope exactly", () => {
    const expected = bridgeTranscriptUpdate(source.messages, {
      sessionIdentity: "session-1",
      generation: "g1",
      contentEpoch: 4,
      revision: 9,
      limit: 100,
      targetBytes: 512 * 1024,
      complete: true,
    });
    const versions: Array<Record<string, string>> = [{}, { version: "1" }, { version: "3" }];
    for (const version of versions) {
      const body = bridgeTranscriptRouteBody(
        source,
        query({ limit: "100", targetBytes: String(512 * 1024), ...version }),
      );
      expect(JSON.stringify(body)).toBe(JSON.stringify(expected));
    }
  });

  test("version=2 answers summaries that advertise details and pages", () => {
    const body = bridgeTranscriptRouteBody(source, query({ version: "2" }));
    if (body.version !== 2 || body.status !== "snapshot") throw new Error("expected v2 snapshot");
    expect(body.value.capabilities).toEqual({ details: true, pages: true });
    expect(body.value.startIndex).toBe(50);
    expect(body.value.historyCursor).toBeString();
    const newest = body.value.messages.at(-1) as Message;
    expect(newest.parts[0]).not.toHaveProperty("toolOutput");
    expect(newest.parts[0]).toHaveProperty("detail");
  });

  test("detail and page read the same source", () => {
    const summary = bridgeTranscriptRouteBody(source, query({ version: "2" }));
    if (summary.version !== 2 || summary.status !== "snapshot") throw new Error("expected v2");
    const locator = ((summary.value.messages.at(-1) as Message).parts[0]!.detail as {
      locator: string;
    })!.locator;
    expect(bridgeTranscriptDetailRouteBody(source, query({ locator }))).toMatchObject({
      status: "ok",
      detail: { toolOutput: "o".repeat(8 * 1024) },
    });
    const page = bridgeTranscriptPageRouteBody(
      source,
      query({ cursor: summary.value.historyCursor!, limit: "20" }),
    );
    expect(page).toMatchObject({ status: "page", startIndex: 30, complete: false });
  });

  test("an unknown session is answered in band, never as an absent route", () => {
    expect(bridgeTranscriptDetailRouteBody(undefined, query({ locator: "bd1.x" }))).toEqual({
      version: 1,
      status: "missing",
    });
    expect(bridgeTranscriptPageRouteBody(undefined, query({ cursor: "bp1.x" }))).toEqual({
      version: 1,
      status: "expired",
    });
  });

  test("a missing locator or cursor is invalid", () => {
    expect(bridgeTranscriptDetailRouteBody(source, query({}))).toEqual({
      version: 1,
      status: "invalid",
    });
    expect(bridgeTranscriptPageRouteBody(source, query({}))).toEqual({
      version: 1,
      status: "invalid",
    });
  });
});

describe("bridge transcript route bodies with earlier history", () => {
  const archived = [
    message("archived0", [
      {
        type: "tool-invocation",
        content: "Read",
        toolUseId: "archived-tool",
        toolOutput: "archived line\n".repeat(1024),
      },
    ]),
    message("archived1"),
  ];
  const withEarlier: BridgeTranscriptSource<Message> = {
    ...source,
    messages: source.messages.slice(0, 3),
    earlier: {
      available: true,
      read: async (ordinal) =>
        ordinal === 1 ? { messages: archived, hasEarlier: false } : undefined,
    },
  };

  test("the summary, the pages and the detail reads agree about an earlier block", async () => {
    const summary = bridgeTranscriptRouteBody(withEarlier, query({ version: "2" }));
    if (summary.version !== 2 || summary.status !== "snapshot") {
      throw new Error("expected a v2 snapshot");
    }
    expect(summary.value.complete).toBe(false);
    const cursor = summary.value.historyCursor!;

    const page = await bridgeTranscriptPageRouteBodyWithEarlier(withEarlier, query({ cursor }));
    if (page.status !== "page") throw new Error("expected a page");
    expect(page.messages.map((entry) => (entry as Message).id)).toEqual(["archived0", "archived1"]);
    expect(page.complete).toBe(true);
    const part = (page.messages[0] as Message).parts[0] as {
      toolOutput?: string;
      detail: { locator: string };
    };
    expect(part.toolOutput).toBeUndefined();

    const locator = part.detail.locator;
    expect(
      await bridgeTranscriptDetailRouteBodyWithEarlier(withEarlier, query({ locator })),
    ).toMatchObject({ status: "ok", detail: { toolOutput: "archived line\n".repeat(1024) } });
    expect(
      await bridgeTranscriptOutputRouteBodyWithEarlier(
        withEarlier,
        query({ locator, mode: "tail", limit: "1024" }),
      ),
    ).toMatchObject({ status: "ok", totalBytes: 14 * 1024 });

    // The helpers that read only the messages cannot resolve either.
    expect(bridgeTranscriptPageRouteBody(withEarlier, query({ cursor }))).toEqual({
      version: 1,
      status: "expired",
    });
    expect(bridgeTranscriptDetailRouteBody(withEarlier, query({ locator }))).toEqual({
      version: 1,
      status: "missing",
    });
  });

  test("archived detail and output locators expire before reading a new generation or epoch", async () => {
    const summary = bridgeTranscriptRouteBody(withEarlier, query({ version: "2" }));
    if (summary.version !== 2 || summary.status !== "snapshot") throw new Error("expected v2");
    const page = await bridgeTranscriptPageRouteBodyWithEarlier(
      withEarlier,
      query({ cursor: summary.value.historyCursor! }),
    );
    if (page.status !== "page") throw new Error("expected a page");
    const { locator } = (page.messages[0] as Message).parts[0]!.detail as { locator: string };
    for (const version of [{ generation: "g2" }, { contentEpoch: 5 }]) {
      let reads = 0;
      const rotated = {
        ...withEarlier,
        ...version,
        // Even if the same row is reachable, an old locator must read nothing.
        earlier: {
          available: true,
          read: async () => {
            reads += 1;
            return { messages: archived, hasEarlier: false };
          },
        },
      };
      expect(
        await bridgeTranscriptDetailRouteBodyWithEarlier(rotated, query({ locator })),
      ).toMatchObject({ status: "expired" });
      expect(
        await bridgeTranscriptOutputRouteBodyWithEarlier(rotated, query({ locator, mode: "tail" })),
      ).toEqual({ status: "expired" });
      expect(reads).toBe(0);
    }
  });

  test("a block that cannot be read answers a detail in band", async () => {
    const summary = bridgeTranscriptRouteBody(withEarlier, query({ version: "2" }));
    if (summary.version !== 2 || summary.status !== "snapshot") {
      throw new Error("expected a v2 snapshot");
    }
    const page = await bridgeTranscriptPageRouteBodyWithEarlier(
      withEarlier,
      query({ cursor: summary.value.historyCursor! }),
    );
    if (page.status !== "page") throw new Error("expected a page");
    const locator = ((page.messages[0] as Message).parts[0] as { detail: { locator: string } })
      .detail.locator;
    const gone: BridgeTranscriptSource<Message> = {
      ...withEarlier,
      earlier: { available: true, read: async () => undefined },
    };
    expect(await bridgeTranscriptDetailRouteBodyWithEarlier(gone, query({ locator }))).toEqual({
      version: 1,
      status: "missing",
    });
    expect(
      await bridgeTranscriptOutputRouteBodyWithEarlier(gone, query({ locator, mode: "tail" })),
    ).toEqual({ status: "expired" });
    const { earlier: _earlier, ...plain } = withEarlier;
    expect(await bridgeTranscriptDetailRouteBodyWithEarlier(plain, query({ locator }))).toEqual({
      version: 1,
      status: "missing",
    });
  });

  test("a source without earlier history behaves as the plain helpers do", async () => {
    const summary = bridgeTranscriptRouteBody(source, query({ version: "2", limit: "100" }));
    if (summary.version !== 2 || summary.status !== "snapshot") {
      throw new Error("expected a v2 snapshot");
    }
    const cursor = summary.value.historyCursor!;
    expect(await bridgeTranscriptPageRouteBodyWithEarlier(source, query({ cursor }))).toEqual(
      bridgeTranscriptPageRouteBody(source, query({ cursor })),
    );
    expect(await bridgeTranscriptPageRouteBodyWithEarlier(undefined, query({ cursor }))).toEqual({
      version: 1,
      status: "expired",
    });
    expect(await bridgeTranscriptDetailRouteBodyWithEarlier(undefined, query({}))).toEqual({
      version: 1,
      status: "missing",
    });
  });
});
