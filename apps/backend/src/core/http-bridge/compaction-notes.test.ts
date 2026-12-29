/** The project notes route of an HTTP bridge, as the provider uses it. */
import { describe, expect, test } from "bun:test";
import { createNativeAgentProvider } from "../native-agent/provider.js";
import { claudeConnection, grokConnection, httpProvider } from "../agent-provider-test-support.js";

const NOTES = { revision: 3, text: "notes" };

describe("HTTP bridge project notes", () => {
  test("hands a text over and reads what was given, without a prompt", async () => {
    const { provider, requests } = httpProvider(
      (_url, init) =>
        Response.json(
          init.method === "POST"
            ? { held: true }
            : { given: { revision: 3, contextGeneration: "g.1" } },
        ),
      claudeConnection,
    );
    await provider.holdCompactionNotes!("s/1", NOTES);
    await provider.holdCompactionNotes!("s/1", null);
    expect(await provider.compactionNotesGiven!("s/1")).toEqual({
      revision: 3,
      contextGeneration: "g.1",
    });
    expect(
      requests.map(({ url, init }) => [
        init.method ?? "GET",
        new URL(url).pathname,
        init.body === undefined ? undefined : JSON.parse(String(init.body)),
      ]),
    ).toEqual([
      ["POST", "/session/s%2F1/project-notes", { projectNotes: NOTES }],
      ["POST", "/session/s%2F1/project-notes", { projectNotes: null }],
      ["GET", "/session/s%2F1/project-notes", undefined],
    ]);
  });

  test.each([404, 405])(
    "a bridge that answers %i has no route, and is not asked again",
    async (status) => {
      const { provider, requests } = httpProvider(
        () => Response.json({ error: "Not found" }, { status }),
        grokConnection,
      );
      await provider.holdCompactionNotes!("s-1", NOTES);
      expect(await provider.compactionNotesGiven!("s-1")).toBeUndefined();
      await provider.holdCompactionNotes!("s-2", NOTES);
      expect(requests).toHaveLength(1);
    },
  );

  test("a failure is reported and says nothing about the route", async () => {
    let status = 500;
    const { provider, requests } = httpProvider(
      () => Response.json({ given: { revision: "3" } }, { status }),
      claudeConnection,
    );
    await expect(provider.holdCompactionNotes!("s-1", NOTES)).rejects.toThrow();
    status = 200;
    // Malformed counts as nothing given.
    expect(await provider.compactionNotesGiven!("s-1")).toBeUndefined();
    expect(requests).toHaveLength(2);
  });

  test("a prompt that names a project puts its notes in the bridge first", async () => {
    const requests: string[] = [];
    const provider = createNativeAgentProvider(claudeConnection, {
      fetch: (async (input, init = {}) => {
        const { pathname } = new URL(String(input));
        if (init.method === "POST") requests.push(`${pathname} ${String(init.body)}`);
        return Response.json(pathname.endsWith("/prompt") ? { status: "processing" } : {});
      }) as typeof fetch,
      compactionNotes: {
        read: async (projectId) => ({ content: `Notes of ${projectId}`, revision: 7 }),
        onChange: () => () => undefined,
      },
    });
    try {
      await provider.send("s-1", "go", { requestId: "r-1", notesProjectId: "project-1" });
      expect(requests).toHaveLength(2);
      expect(requests[0]).toStartWith('/session/s-1/project-notes {"projectNotes":{"revision":7');
      expect(requests[0]).toContain("| Notes of project-1");
      expect(requests[1]).toStartWith("/session/s-1/prompt ");
      expect(requests[1]).not.toContain("Notes of");
      await provider.send("s-2", "go", { requestId: "r-2" });
      expect(requests).toHaveLength(3);
    } finally {
      await provider.dispose?.();
    }
  });
});
