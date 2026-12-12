/**
 * Unread confirmation with a held token (network-bytes 2004): a `freshSource`
 * read that names the reader's token waits for the provider and answers
 * `unchanged` (marked with its freshness) or a delta, never the cached view and
 * never the whole window again.
 */
import { describe, expect, test } from "bun:test";
import type { NativeAgentTranscriptUpdate } from "@orkestrator/protocol/native-agent";
import type { ProviderTranscriptSnapshot } from "../agent-provider-contract.js";
import { createProviderStub, withService } from "./service-projection-test-support.js";

type Row = {
  id: string;
  role: "assistant";
  content: string;
  parts: unknown[];
  createdAt: string;
};

const row = (id: string): Row => ({
  id,
  role: "assistant",
  content: `${id} ${"x".repeat(4_000)}`,
  parts: [],
  createdAt: "2026-12-12T00:00:00.000Z",
});

const identity = {
  environmentId: "env-1",
  agent: "codex" as const,
  logicalSessionKey: "env-env-1:unread",
};
const read = {
  ...identity,
  viewVersion: 1 as const,
  liveWindow: { messages: 100, targetBytes: 512 * 1024 },
};

async function withTranscript(
  initial: Row[],
  run: (context: {
    history: Row[];
    service: Parameters<Parameters<typeof withService>[1]>[0]["service"];
    providerReads: () => number;
  }) => Promise<void>,
): Promise<void> {
  const history = [...initial];
  let reads = 0;
  const stub = createProviderStub("codex", {
    transcriptSnapshot: async (_sessionId, options) => {
      reads += 1;
      const messages = history.slice(-options.limit);
      return {
        messages,
        historyStartIndex: history.length - messages.length,
        sourceToken: `source-${Bun.hash(JSON.stringify(history))}`,
        complete: messages.length === history.length,
        historyEpoch: "epoch-1",
        historyPageable: true,
        freshness: "current",
      } satisfies ProviderTranscriptSnapshot;
    },
    messages: async () => history,
  });
  await withService(
    { prefix: "ork-unread-confirm-", provider: async () => stub.provider },
    async ({ service }) => {
      await service.ensureSession(identity);
      await run({ history, service, providerReads: () => reads });
    },
  );
}

const bytes = (update: NativeAgentTranscriptUpdate) =>
  new TextEncoder().encode(JSON.stringify(update)).byteLength;

describe("unread confirmation with a held token (2004)", () => {
  test("a current token gets a fresh `unchanged`, marked with its freshness", async () => {
    const rows = Array.from({ length: 40 }, (_, index) => row(`m${index}`));
    await withTranscript(rows, async ({ service, providerReads }) => {
      const first = await service.getTranscriptUpdate(read);
      if (first.status !== "snapshot") throw new Error(`expected a snapshot: ${first.status}`);
      const before = providerReads();
      const update = await service.getTranscriptUpdate({
        ...read,
        knownToken: first.token,
        freshSource: true,
      });
      expect(update.status).toBe("unchanged");
      if (update.status !== "unchanged") return;
      expect(update.freshness).toBe("current");
      // It waited for a provider read made for this request.
      expect(providerReads()).toBeGreaterThan(before);
      // A whole window was the price before: the answer is a few hundred bytes.
      expect(bytes(update)).toBeLessThan(400);
      expect(bytes(first)).toBeGreaterThan(100_000);
    });
  });

  test("an ordinary conditional `unchanged` carries no freshness marker", async () => {
    await withTranscript([row("m1")], async ({ service }) => {
      const first = await service.getTranscriptUpdate(read);
      if (first.status !== "snapshot") throw new Error(`expected a snapshot: ${first.status}`);
      const update = await service.getTranscriptUpdate({ ...read, knownToken: first.token });
      expect(update.status).toBe("unchanged");
      expect("freshness" in update).toBe(false);
    });
  });

  test("a turn end with a viewer holding a current token transfers a delta-sized answer", async () => {
    const rows = Array.from({ length: 40 }, (_, index) => row(`m${index}`));
    await withTranscript(rows, async ({ history, service }) => {
      const first = await service.getTranscriptUpdate(read);
      if (first.status !== "snapshot") throw new Error(`expected a snapshot: ${first.status}`);
      history.push(row("turn-end"));
      const update = await service.getTranscriptUpdate({
        ...read,
        knownToken: first.token,
        freshSource: true,
      });
      if (update.status !== "delta") throw new Error(`expected a delta: ${update.status}`);
      expect(update.delta.freshness).toBe("current");
      expect(update.delta.messageUpserts.map((message) => (message as Row).id)).toEqual([
        "turn-end",
      ]);
      const forced = await service.getTranscriptUpdate({
        ...read,
        forceSnapshot: true,
        freshSource: true,
      });
      if (forced.status !== "snapshot") throw new Error(`expected a snapshot: ${forced.status}`);
      // One row against the whole window the forced read sent before.
      expect(bytes(update)).toBeLessThan(bytes(forced) / 10);
    });
  });

  test("a reader behind the cache is answered from the provider, never the cached view", async () => {
    await withTranscript([row("m1"), row("m2")], async ({ history, service }) => {
      const first = await service.getTranscriptUpdate(read);
      if (first.status !== "snapshot") throw new Error(`expected a snapshot: ${first.status}`);
      // Another reader moves the cached view on.
      history.push(row("m3"));
      await service.getTranscriptUpdate({ ...read, forceSnapshot: true });
      history.push(row("m4"));
      const update = await service.getTranscriptUpdate({
        ...read,
        knownToken: first.token,
        freshSource: true,
      });
      if (update.status === "delta") {
        expect(update.delta.freshness).toBe("current");
        expect(update.delta.messageUpserts.map((message) => (message as Row).id)).toEqual([
          "m3",
          "m4",
        ]);
      } else if (update.status === "snapshot") {
        expect(update.value.freshness).toBe("current");
        expect(update.value.messages.map((message) => (message as Row).id)).toEqual([
          "m1",
          "m2",
          "m3",
          "m4",
        ]);
      } else {
        throw new Error(`expected a view: ${update.status}`);
      }
    });
  });

  test("without a token, a fresh-source read is still a snapshot", async () => {
    await withTranscript([row("m1")], async ({ service }) => {
      const update = await service.getTranscriptUpdate({ ...read, freshSource: true });
      expect(update.status).toBe("snapshot");
    });
  });
});
