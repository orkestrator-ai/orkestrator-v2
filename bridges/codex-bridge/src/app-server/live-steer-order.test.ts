/**
 * Where the **real** pinned `codex app-server` reports a message sent into a
 * running turn, and that the bridge shows it there.
 *
 * A loopback Responses endpoint plays the model, so nothing reaches a provider
 * and no credits are spent. Gated like the other live contract tests because
 * it needs the pinned binary:
 *
 *   RUN_LIVE_CODEX_APP_SERVER=1 \
 *     bun test bridges/codex-bridge/src/app-server/live-steer-order.test.ts
 *
 * Two facts carry the bridge's placement (`app-server-runtime-steers.ts`).
 * Right after `turn/steer` is accepted, thread history does not hold the
 * message. And app-server streams it as a `userMessage` item with the client
 * id it was sent with, after the last item of the response before it and
 * before the first item of the reply. If the item loses its client id or its
 * place, the bridge falls back to history and the reply can show above the
 * message again.
 */
import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppServerRuntime } from "../app-server-runtime.js";
import { codexAppServerConfigOverrides } from "../codex-config.js";
import { AppServerEngine } from "../engine/app-server-engine.js";
import { hydrateMessagesFromPersistedSession } from "../history/rollout.js";
import type { NormalizedMessage } from "../messages/types.js";
import { resolveCodexBinary } from "./live-binary.js";

// See `live-contract.test.ts`: the test preload replaces `Response`, and
// `Bun.serve` only accepts its own.
const NATIVE_WEB_PLATFORM_KEY = Symbol.for("orkestrator.tests.native-web-platform");
const NativeResponse =
  (globalThis as typeof globalThis & { [key: symbol]: { Response?: typeof Response } | undefined })[
    NATIVE_WEB_PLATFORM_KEY
  ]?.Response ?? Response;

const LIVE = process.env.RUN_LIVE_CODEX_APP_SERVER === "1";
const describeLive = LIVE ? describe : describe.skip;

/** A command that is still running when the message is sent. */
const RUNNING_CELL =
  'text(JSON.stringify(await tools.exec_command({ cmd: "sleep 3", yield_time_ms: 10000 })));';

/**
 * The model: its first response is a streamed text the test ends, or a running
 * command. Every later one is a short streamed reply.
 */
function startModel(first: "text" | "command") {
  let sampled = 0;
  let finishFirst!: () => void;
  const firstMayFinish = new Promise<void>((resolve) => (finishFirst = resolve));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, bun) {
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket" && bun.upgrade(request)) {
        return undefined;
      }
      return new NativeResponse("not served", { status: 400 });
    },
    websocket: {
      async message(socket, raw) {
        const frame = JSON.parse(String(raw)) as { type?: string; generate?: boolean };
        if (frame.type !== "response.create") return;
        const send = (event: unknown) => socket.send(JSON.stringify(event));
        const id = `resp_${Math.random().toString(36).slice(2)}`;
        send({ type: "response.created", response: { id } });
        if (frame.generate !== false) {
          sampled += 1;
          const number = sampled;
          if (number === 1 && first === "command") {
            const item = {
              type: "custom_tool_call",
              id: "ctc_1",
              call_id: "call_1",
              name: "exec",
              input: RUNNING_CELL,
              status: "completed",
            };
            send({ type: "response.output_item.done", output_index: 0, item });
          } else {
            const text = number === 1 ? "before" : `reply ${number - 1}`;
            const message = { type: "message", id: `msg_${number}`, role: "assistant" };
            send({
              type: "response.output_item.added",
              output_index: 0,
              item: { ...message, content: [], status: "in_progress" },
            });
            send({
              type: "response.output_text.delta",
              item_id: message.id,
              output_index: 0,
              content_index: 0,
              delta: text,
            });
            if (number === 1) await firstMayFinish;
            send({
              type: "response.output_item.done",
              output_index: 0,
              item: {
                ...message,
                content: [{ type: "output_text", text, annotations: [] }],
                status: "completed",
              },
            });
          }
        }
        send({
          type: "response.completed",
          response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
        });
      },
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    finishFirst,
    stop: () => server.stop(true),
  };
}

async function until(predicate: () => boolean, what: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

/** Runs every step, newest first, even after one throws. */
async function tearDown(steps: ReadonlyArray<() => unknown>): Promise<void> {
  const failures: unknown[] = [];
  for (const step of steps.toReversed()) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "Teardown failed");
}

const shape = (messages: readonly NormalizedMessage[]) =>
  messages
    .map((message) =>
      message.parts.some((part) => part.type === "tool-invocation")
        ? "[command]"
        : `${message.role}: ${message.content}`,
    )
    .filter((row) => row !== "assistant: ");

describeLive("live steer order", () => {
  for (const [first, above] of [
    ["text", "assistant: before"],
    ["command", "[command]"],
  ] as const) {
    test(`a message sent during a running ${first} stands above its reply, live and reloaded`, async () => {
      // First: a missing or mismatched binary fails here, with nothing to undo.
      const codexPath = await realpath(await resolveCodexBinary());
      const codexHome = await mkdtemp(join(tmpdir(), "ork-steer-order-home-"));
      const workspace = await realpath(await mkdtemp(join(tmpdir(), "ork-steer-order-ws-")));
      // Never a real key: the only server it can reach is the loopback fake.
      await writeFile(
        join(codexHome, "auth.json"),
        JSON.stringify({ OPENAI_API_KEY: "sk-orkestrator-loopback-probe" }),
        { mode: 0o600 },
      );
      const previousCodexHome = process.env.CODEX_HOME;
      const teardown: Array<() => unknown> = [];
      try {
        process.env.CODEX_HOME = codexHome;
        teardown.push(() => {
          if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
          else process.env.CODEX_HOME = previousCodexHome;
        });
        const model = startModel(first);
        teardown.push(() => model.stop());
        const engine = new AppServerEngine({
          codexPath,
          cwd: workspace,
          codexHome,
          clientInfo: { name: "orkestrator", title: "Orkestrator", version: "2.4.9" },
          configOverrides: {
            ...codexAppServerConfigOverrides({}),
            openai_base_url: JSON.stringify(model.baseUrl),
          },
          supervisorOverrides: { pidFileEnabled: false },
        });
        teardown.push(() => engine.stop());
        /** Item events in the order they arrived: a steer's id, or the item's type. */
        const stream: string[] = [];
        engine.subscribe((event) => {
          if (event.kind === "user.message") stream.push(event.clientId);
          else if (event.kind === "item.started") stream.push(event.item.type);
        });
        let idle = false;
        const runtime = new AppServerRuntime({
          engine,
          codexHome,
          cwd: workspace,
          emit: (event) => {
            if (event.type === "session.idle") idle = true;
          },
          loadCachedModels: async () => ({ models: [], source: "fallback" }),
          sweepIntervalMs: 0,
        });
        // The model may still be holding its first response open.
        teardown.push(
          () => runtime.stop(),
          () => model.finishFirst(),
        );
        await runtime.start();
        const { sessionId } = runtime.createSession({ mode: "build" });
        await runtime.prompt(sessionId, { prompt: "go", requestId: "prompt", attachments: [] });
        const item = first === "text" ? "agent_message" : "command_execution";
        await until(() => stream.includes(item), "the first response");
        const context = runtime.getRegistry().getThreadForSession(sessionId)!;
        const turnId = context.activeTurn!.turnId;

        // What history knows the moment the message is accepted.
        const steerTurn = engine.steerTurn.bind(engine);
        let history: string | undefined;
        engine.steerTurn = async (...args) => {
          const accepted = await steerTurn(...args);
          history = (await engine.reconcileRequest(context.threadId, "steer")).result;
          return accepted;
        };
        expect(await runtime.steerSession(sessionId, "message", turnId, "steer")).toBe("accepted");
        if (first === "text") expect(history).toBe("absent");
        model.finishFirst();
        await until(() => idle, "the turn to finish");
        await runtime.drainPendingWork();

        // Started, then completed: both between the response and the reply.
        expect(stream).toEqual(["prompt", "prompt", item, "steer", "steer", "agent_message"]);
        const rows = ["user: go", above, "user: message", "assistant: reply 1"];
        expect(shape(runtime.getCachedMessages(sessionId)!.messages)).toEqual(rows);
        const reloaded = await hydrateMessagesFromPersistedSession(context.threadId, {});
        expect(shape(reloaded.messages)).toEqual(rows);
      } finally {
        await tearDown(teardown);
      }
    }, 90_000);
  }
});
