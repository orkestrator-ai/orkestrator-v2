import { describe, expect, test } from "bun:test";
import {
  applyNativeAgentTranscriptDelta,
  type NativeAgentTranscriptView,
} from "@orkestrator/protocol/native-agent";
import { expandNativeAgentLeanTranscriptPart } from "@orkestrator/protocol/native-agent-lean-update";
import { bridgeTranscriptUpdate } from "@orkestrator/protocol/node/progressive-transcript";
import { leanLiveUpdate } from "./lean-live-update.js";
import { createProviderStub, withService } from "./service-projection-test-support.js";

const liveWindow = { messages: 100, targetBytes: 512 * 1024 } as const;
const createdAt = "2026-12-12T00:00:00.000Z";

type Row = Record<string, unknown> & { id: string; content: string; parts: unknown[] };

function prompt(id: string): Row {
  return { id, role: "user", content: id, parts: [{ type: "text", content: id }], createdAt };
}

/** An answer whose tool cards and prose grow, the patch fixture's shape. */
function answer(id: string, tools: number, text: string): Row {
  return {
    id,
    role: "assistant",
    content: text,
    parts: [
      ...Array.from({ length: tools }, (_, index) => ({
        type: "tool-invocation",
        content: `Read file ${index}`,
        sourcePartId: `${id}:${index}`,
        toolUseId: `${id}-call-${index}`,
        toolName: "read",
        toolArgs: { path: `src/file-${index}.ts` },
        toolState: "success",
        toolOutput: `contents of file ${index} `.repeat(20),
      })),
      { type: "text", content: text, sourcePartId: `${id}:text` },
    ],
    createdAt,
  };
}

const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

async function withSession(
  rows: () => Row[],
  run: (session: {
    service: Parameters<Parameters<typeof withService>[1]>[0]["service"];
    identity: { environmentId: string; agent: "codex"; logicalSessionKey: string };
    bump: () => void;
  }) => Promise<void>,
) {
  let revision = 1;
  const stub = createProviderStub("codex", {
    transcriptSnapshot: async (_id, options) => {
      const update = bridgeTranscriptUpdate(rows(), {
        sessionIdentity: "s",
        generation: 1,
        contentEpoch: 1,
        revision,
        limit: options.limit,
        targetBytes: options.targetBytes,
        complete: false,
        ...(options.knownSourceToken ? { knownToken: options.knownSourceToken } : {}),
      });
      if (update.status === "unchanged") return { unchanged: true, sourceToken: update.token };
      return {
        messages: update.value.messages,
        historyStartIndex: update.value.startIndex,
        sourceToken: update.token,
        complete: false,
        historyEpoch: "1:1",
        freshness: "current" as const,
      };
    },
  });
  await withService(
    { prefix: "orkestrator-lean-live-", provider: async () => stub.provider },
    async ({ service }) => {
      const identity = {
        environmentId: "env-1",
        agent: "codex" as const,
        logicalSessionKey: "env-env-1:lean",
      };
      await service.ensureSession(identity);
      await run({ service, identity, bump: () => (revision += 1) });
    },
  );
}

describe("lean live updates over real transcript deltas (2006, 2009)", () => {
  test("each lean delta applied to its base equals the whole delta, and is smaller", async () => {
    let conversation: Row[] = [prompt("p0"), answer("a0", 3, "Working")];
    await withSession(
      () => conversation,
      async ({ service, identity, bump }) => {
        const first = await service.getTranscriptUpdate({
          ...identity,
          viewVersion: 1,
          liveWindow,
        });
        const state = await service.getSessionStateUpdate({ ...identity, viewVersion: 1 });
        if (first.status !== "snapshot" || state.status !== "snapshot") {
          throw new Error("expected snapshots");
        }
        let held: NativeAgentTranscriptView = wire(first.value);
        let token = first.token;
        const rounds: Array<[string, () => void]> = [
          ["prose grows", () => (conversation[1] = answer("a0", 3, "Working on it"))],
          ["a tool card joins", () => (conversation[1] = answer("a0", 4, "Working on it"))],
          [
            "a row joins the tail",
            () => conversation.push(prompt("p1"), answer("a1", 0, "Second answer")),
          ],
          [
            "rows fill the window past its limit",
            () => {
              for (let index = 2; index < 60; index += 1) {
                conversation.push(prompt(`p${index}`), answer(`a${index}`, 0, `answer ${index}`));
              }
            },
          ],
          [
            "one more row joins a full window",
            () => conversation.push(prompt("p60"), answer("a60", 0, "newest")),
          ],
          [
            "prose grows in a full window",
            () => (conversation[conversation.length - 1] = answer("a60", 0, "newest, more")),
          ],
        ];
        let leanBytes = 0;
        let wholeBytes = 0;
        for (const [name, change] of rounds) {
          change();
          bump();
          const whole = await service.getLiveUpdate({
            ...identity,
            viewVersion: 1,
            liveWindow,
            transcriptToken: token,
            stateToken: state.token,
            patchVersion: 2,
          });
          if (whole.transcript.status === "snapshot" && name.startsWith("rows fill")) {
            // Sixty rows at once: a snapshot is the smaller answer, in both forms.
            held = wire(whole.transcript.value);
            token = whole.transcript.token;
            continue;
          }
          if (whole.transcript.status !== "delta") {
            throw new Error(`${name}: expected a delta, got ${whole.transcript.status}`);
          }
          const lean = wire(
            leanLiveUpdate(whole, { transcriptToken: token, stateToken: state.token }),
          );
          expect(lean.transcript).toMatchObject({ status: "delta", lean: 1 });
          expect(lean.state).toEqual({ viewVersion: 1, status: "unchanged", lean: 1 });
          const expanded = expandNativeAgentLeanTranscriptPart(lean.transcript, {
            transcriptToken: token,
            transcriptView: held,
            stateToken: state.token,
            stateIdentity: held.identity,
          });
          if (expanded?.status !== "delta") throw new Error(`${name}: expansion failed`);
          expect(expanded.baseToken).toBe(token);
          const viaLean = applyNativeAgentTranscriptDelta(held, expanded.delta);
          const viaWhole = applyNativeAgentTranscriptDelta(held, wire(whole.transcript.delta));
          expect(viaWhole).not.toBeNull();
          expect(wire(viaLean)).toEqual(wire(viaWhole));
          leanBytes += Buffer.byteLength(JSON.stringify(lean));
          wholeBytes += Buffer.byteLength(JSON.stringify(whole));
          if (name === "one more row joins a full window") {
            // 2009: the window's id list travels as the new ids, not as all of them.
            const leanDelta = (lean.transcript as unknown as { delta: Record<string, unknown> })
              .delta;
            expect(leanDelta.liveMessageIds).toBeUndefined();
            expect(
              Buffer.byteLength(JSON.stringify({ splice: leanDelta.liveMessageSplice })),
            ).toBeLessThan(200);
            expect(whole.transcript.delta.liveMessageIds?.length).toBeGreaterThanOrEqual(100);
          }
          held = viaWhole!;
          token = whole.transcript.token;
        }
        expect(leanBytes).toBeLessThan(wholeBytes);
      },
    );
  });

  test("a client that did not ask gets today's answers; one that asked gets lean ones", async () => {
    const conversation: Row[] = [prompt("p0"), answer("a0", 1, "Done")];
    await withSession(
      () => conversation,
      async ({ service, identity }) => {
        const first = await service.getTranscriptUpdate({
          ...identity,
          viewVersion: 1,
          liveWindow,
        });
        const state = await service.getSessionStateUpdate({ ...identity, viewVersion: 1 });
        if (first.status !== "snapshot" || state.status !== "snapshot") {
          throw new Error("expected snapshots");
        }
        const input = {
          ...identity,
          viewVersion: 1 as const,
          liveWindow,
          transcriptToken: first.token,
          stateToken: state.token,
        };
        const whole = await service.getLiveUpdate(input);
        expect(whole.transcript).toMatchObject({ status: "unchanged", token: first.token });
        expect(whole.state).toMatchObject({ status: "unchanged", token: state.token });
        const lean = await service.getLiveUpdate({ ...input, leanVersion: 1 });
        expect(lean).toEqual({
          viewVersion: 1,
          transcript: { viewVersion: 1, status: "unchanged", lean: 1 },
          state: { viewVersion: 1, status: "unchanged", lean: 1 },
        });
        expect(Buffer.byteLength(JSON.stringify({ result: lean }))).toBeLessThan(200);
        expect(Buffer.byteLength(JSON.stringify({ result: whole }))).toBeGreaterThan(600);
        // A stale token still gets a snapshot, whole.
        const stale = await service.getLiveUpdate({
          ...input,
          transcriptToken: "stale",
          leanVersion: 1,
        });
        expect(stale.transcript).toMatchObject({ status: "snapshot" });
      },
    );
  });
});
