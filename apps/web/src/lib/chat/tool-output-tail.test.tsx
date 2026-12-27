/**
 * The bounded output tail of an expanded running tool row
 * (docs/architecture/push-events.md, "The `tool-output` topic"): expanding
 * reads the tail and subscribes to the call's key, a frame reads forward from
 * the held end, "load earlier" reads before the held start, and collapsing
 * releases the subscription and stops reading.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { useMemo, useState, type ReactNode } from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import {
  sliceToolOutput,
  type NativeAgentToolOutputRead,
} from "@orkestrator/protocol/native-agent-tool-output";
import {
  PUSH_CHANGED_EVENT,
  PUSH_STREAM_STATE_EVENT,
  type PushSetSubscriptionsArgs,
} from "@orkestrator/protocol/push-events";
import { formatToolOutputPushKey } from "@orkestrator/protocol/push-tool-output-topic";
import { ManualClock } from "@orkestrator/protocol/testing/manual-clock";
import { FakeNodeClient, cleanupNodeScopes, renderInNodeScope } from "@/test/render-in-node-scope";
import { useNodeScope } from "@/lib/node-scope/providers";
import { pushClientFor } from "@/lib/push/push-subscriptions";
import { TerminalProvider } from "@/contexts";
import { NativeMessage } from "@/components/chat/NativeMessage";
import { useMessagePartExpansionStore } from "@/stores/messagePartExpansionStore";
import type { NativeMessagePart } from "@/lib/chat/native-message-types";
import {
  ToolOutputTailContext,
  TOOL_OUTPUT_TAIL_MAX_HELD_BYTES,
  useToolOutputTail,
  type ToolOutputTailSource,
} from "./tool-output-tail";

const STREAM = "stream-aaaaaaaaaaaaaaaa";
const SESSION = { environmentId: "env-1", agent: "codex" as const, logicalSessionKey: "tab-1" };
const KEY = formatToolOutputPushKey({ ...SESSION, toolUseId: "call-1" });

type ReadInput = Parameters<ToolOutputTailSource["read"]>[0];

/** The call's output on the "backend", and every read made of it. */
function fakeCall(initial: string, complete = false) {
  const state = {
    output: initial,
    complete,
    failNext: false,
    status: "ok" as "ok" | "missing" | "pending",
  };
  const reads: ReadInput[] = [];
  const read = async (input: ReadInput): Promise<NativeAgentToolOutputRead> => {
    reads.push(input);
    if (state.failNext) {
      state.failNext = false;
      throw new Error("Temporary read failure");
    }
    if (state.status !== "ok") return { status: state.status };
    return {
      status: "ok",
      complete: state.complete,
      ...sliceToolOutput(state.output, input),
    };
  };
  return { state, reads, read };
}

function pushClient() {
  return new FakeNodeClient({
    invoke: {
      push_set_subscriptions: (args: Readonly<Record<string, unknown>>) => {
        const set = args as unknown as PushSetSubscriptionsArgs;
        return {
          status: "applied",
          setRevision: set.setRevision,
          seqBase: 0,
          subscriptions: set.subscriptions.map(({ topic, key }) => ({
            topic,
            key,
            status: "ok",
            generation: "g1",
            revision: 0,
          })),
        };
      },
    },
  });
}

function TailProvider({
  sessionKey = SESSION.logicalSessionKey,
  read,
  timers,
  active,
  children,
}: {
  sessionKey?: string;
  read: ToolOutputTailSource["read"];
  timers: ManualClock;
  active?: boolean;
  children: ReactNode;
}) {
  const scope = useNodeScope();
  const value = useMemo<ToolOutputTailSource>(
    () => ({ scope, ...SESSION, logicalSessionKey: sessionKey, read, timers, active }),
    [scope, read, timers, active, sessionKey],
  );
  return <ToolOutputTailContext.Provider value={value}>{children}</ToolOutputTailContext.Provider>;
}

function Probe({
  initiallyOpen = true,
  messageId,
}: {
  initiallyOpen?: boolean;
  messageId?: string;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const tail = useToolOutputTail("call-1", "ref-1", open, messageId);
  return (
    <div>
      <button type="button" onClick={() => setOpen((value) => !value)}>
        toggle
      </button>
      <button type="button" onClick={() => tail?.loadEarlier()}>
        earlier
      </button>
      <pre data-testid="text">{tail?.text ?? ""}</pre>
      <span
        data-testid="tail"
        data-active={tail ? "yes" : "no"}
        data-loading={tail?.loading ? "yes" : "no"}
        data-earlier={tail?.earlierBytes ?? -1}
        data-complete={tail?.complete ? "yes" : "no"}
      />
    </div>
  );
}

function setup(initial: string, ui: ReactNode = <Probe />, complete = false) {
  const call = fakeCall(initial, complete);
  const client = pushClient();
  // The row's poll runs on this clock; nothing in it fires unless advanced.
  const clock = new ManualClock();
  const view = renderInNodeScope(
    <TailProvider read={call.read} timers={clock}>
      {ui}
    </TailProvider>,
    { client },
  );
  const sets = () => client.calls("push_set_subscriptions");
  const lastKeys = () =>
    (sets().at(-1)?.args as unknown as PushSetSubscriptionsArgs | undefined)?.subscriptions.map(
      (entry) => entry.key,
    ) ?? [];
  const connect = async () => {
    await act(async () => {
      client.emit(PUSH_STREAM_STATE_EVENT, {
        state: "connected",
        offer: { versions: [1], streamId: STREAM },
      });
    });
  };
  let seq = 0;
  const frame = async () => {
    seq += 1;
    await act(async () => {
      client.emit(PUSH_CHANGED_EVENT, {
        seq,
        changes: [
          { topic: "tool-output", key: KEY, generation: "g1", revision: seq, parts: ["output"] },
        ],
      });
    });
  };
  const text = () => screen.getByTestId("text").textContent;
  const tail = () => screen.getByTestId("tail");
  /** Run the row's due poll ticks and settle the reads they start. */
  const advance = (ms: number) => act(async () => void (await clock.advanceAsync(ms)));
  const rerender = (next: ReactNode, active = true) =>
    view.rerender(
      <TailProvider read={call.read} timers={clock} active={active}>
        {next}
      </TailProvider>,
    );
  return {
    call,
    client,
    clock,
    view,
    sets,
    lastKeys,
    connect,
    frame,
    text,
    tail,
    advance,
    rerender,
  };
}

afterEach(() => {
  cleanupNodeScopes();
  useMessagePartExpansionStore.getState().reset();
});

describe("useToolOutputTail", () => {
  test("reads the tail on expanding, subscribes, and appends from its cursor on each frame", async () => {
    const h = setup("line 1\n");
    await waitFor(() => expect(h.text()).toBe("line 1\n"));
    expect(h.call.reads[0]).toMatchObject({ mode: "tail", toolUseId: "call-1" });
    await h.connect();
    await waitFor(() =>
      expect(pushClientFor(h.view.scope).isHealthy("tool-output", KEY)).toBe(true),
    );
    expect(h.lastKeys()).toEqual([KEY]);

    h.call.state.output += "line 2\n";
    const before = h.call.reads.length;
    await h.frame();
    await waitFor(() => expect(h.text()).toBe("line 1\nline 2\n"));
    const forward = h.call.reads.slice(before).find((read) => read.mode === "range");
    expect(forward).toMatchObject({ mode: "range", cursor: 7 });
    expect(forward?.anchor).toBeDefined();
  });

  test("collapsing releases the subscription and stops reading", async () => {
    const h = setup("running\n");
    await waitFor(() => expect(h.text()).toBe("running\n"));
    await h.connect();
    await waitFor(() => expect(h.lastKeys()).toEqual([KEY]));
    fireEvent.click(screen.getByText("toggle"));
    await waitFor(() => expect(h.lastKeys()).toEqual([]));
    expect(h.tail().dataset.active).toBe("no");
    expect(h.text()).toBe("");
    // Nothing is armed: no poll, and a frame for the key reads nothing (a
    // read would have been sent synchronously from the frame's listener).
    expect(h.clock.pendingCount()).toBe(0);
    const reads = h.call.reads.length;
    h.call.state.output += "more\n";
    await h.frame();
    await h.advance(60_000);
    expect(h.call.reads.length).toBe(reads);
  });

  test("a collapsed row reads and subscribes to nothing", async () => {
    const h = setup("quiet\n", <Probe initiallyOpen={false} />);
    await h.connect();
    expect(h.clock.pendingCount()).toBe(0);
    await h.advance(60_000);
    expect(h.call.reads).toHaveLength(0);
    expect(h.lastKeys()).toEqual([]);
  });

  test("load earlier reads the range before the held start and prepends it", async () => {
    const output = `${"a".repeat(40_000)}\n${"b".repeat(20_000)}\n`;
    const h = setup(output);
    await waitFor(() => expect(h.tail().dataset.loading).toBe("no"));
    expect(Number(h.tail().dataset.earlier)).toBe(output.length - 32 * 1024);
    fireEvent.click(screen.getByText("earlier"));
    await waitFor(() => expect(h.tail().dataset.earlier).toBe("0"));
    const earlier = h.call.reads.find((read) => read.mode === "before");
    expect(earlier).toMatchObject({ cursor: output.length - 32 * 1024 });
    expect(h.text()).toBe(output);
  });

  test("a hidden mounted tab releases output observation and resumes its open row", async () => {
    const h = setup("before");
    await waitFor(() => expect(h.text()).toBe("before"));
    await h.connect();
    await waitFor(() => expect(h.lastKeys()).toEqual([KEY]));
    h.rerender(<Probe />, false);
    await waitFor(() => expect(h.lastKeys()).toEqual([]));
    const reads = h.call.reads.length;
    await h.advance(60_000);
    expect(h.call.reads).toHaveLength(reads);
    h.call.state.output = "after";
    h.rerender(<Probe />);
    await waitFor(() => expect(h.text()).toBe("after"));
    await waitFor(() => expect(h.lastKeys()).toEqual([KEY]));
  });

  test("ignores a late read after switching sessions with the same call id", async () => {
    const old = Promise.withResolvers<NativeAgentToolOutputRead>();
    const current = fakeCall("new session");
    const timers = new ManualClock();
    const read: ToolOutputTailSource["read"] = (input) =>
      input.logicalSessionKey === "old" ? old.promise : current.read(input);
    const row = (key: string) => (
      <TailProvider sessionKey={key} read={read} timers={timers}>
        <Probe />
      </TailProvider>
    );
    const view = renderInNodeScope(row("old"), { client: pushClient() });
    await act(async () => {
      await Promise.resolve();
    });
    view.rerender(row("new"));
    await screen.findByText("new session");
    await act(async () => {
      old.resolve({
        status: "ok",
        complete: true,
        ...sliceToolOutput("old session", { mode: "tail", limit: 32 }),
      });
    });
    expect(screen.getByTestId("text").textContent).toBe("new session");
  });

  test("a reused call ID starts a separate tail when the row changes", async () => {
    const h = setup("first row", <Probe messageId="first" />);
    await waitFor(() => expect(h.text()).toBe("first row"));
    await h.connect();
    const key = (messageId: string) =>
      formatToolOutputPushKey({ ...SESSION, toolUseId: "call-1", messageId });
    await waitFor(() => expect(h.lastKeys()).toEqual([key("first")]));
    h.call.state.output = "second row";
    h.rerender(<Probe messageId="second" />);
    await waitFor(() => expect(h.text()).toBe("second row"));
    await waitFor(() => expect(h.lastKeys()).toEqual([key("second")]));
    expect(h.call.reads.find((read) => read.messageId === "second")).toMatchObject({
      toolUseId: "call-1",
      messageId: "second",
      mode: "tail",
    });
  });

  test("a temporarily absent occurrence keeps held output and follows its final update", async () => {
    const h = setup("partial");
    await waitFor(() => expect(h.text()).toBe("partial"));
    await h.connect();
    await waitFor(() => expect(h.lastKeys()).toEqual([KEY]));
    h.call.state.status = "pending";
    await h.frame();
    expect(h.text()).toBe("partial");
    expect(h.lastKeys()).toEqual([KEY]);
    h.call.state.output = "partial and final";
    h.call.state.status = "ok";
    h.call.state.complete = true;
    await h.frame();
    await waitFor(() => expect(h.text()).toBe("partial and final"));
    expect(h.tail().dataset.complete).toBe("yes");
  });

  test("a completed call stops subscribing", async () => {
    const h = setup("done\n", <Probe />, true);
    // Completion disarms the poll and leaves nothing to subscribe. The poll
    // is cleared by a passive effect, which React may run after the commit
    // that shows completion, so wait for both rather than reading the clock
    // the moment the DOM changes (flake case 10088).
    await waitFor(() => {
      expect(h.tail().dataset.complete).toBe("yes");
      expect(h.clock.pendingCount()).toBe(0);
    });
    await h.connect();
    expect(h.lastKeys()).toEqual([]);
    await h.advance(60_000);
    expect(h.call.reads).toHaveLength(1);
  });

  test("drains a multi-page final burst before releasing the subscription", async () => {
    const h = setup("start");
    await waitFor(() => expect(h.text()).toBe("start"));
    await h.connect();
    await waitFor(() => expect(h.lastKeys()).toEqual([KEY]));
    h.call.state.output += "x".repeat(70 * 1024) + "final marker";
    h.call.state.complete = true;
    await h.frame();
    await waitFor(() => expect(h.tail().dataset.complete).toBe("yes"));
    expect(h.text()).toBe(h.call.state.output);
    expect(h.call.reads.filter((read) => read.mode === "range").length).toBeGreaterThanOrEqual(3);
    await waitFor(() => expect(h.lastKeys()).toEqual([]));
  });

  test("a transient range error preserves the held text and retries on the next poll", async () => {
    const h = setup("start");
    await waitFor(() => expect(h.text()).toBe("start"));
    h.call.state.output += " and recovered";
    h.call.state.failNext = true;
    await h.advance(2_000);
    expect(h.text()).toBe("start");
    expect(h.tail().dataset.active).toBe("yes");
    await h.advance(2_000);
    expect(h.text()).toBe("start and recovered");
  });

  test("trimming advances the cursor by whole code points", async () => {
    const h = setup("😀");
    await waitFor(() => expect(h.text()).toBe("😀"));
    const text = "a".repeat(16 * 1024);
    while (h.call.state.output.length < TOOL_OUTPUT_TAIL_MAX_HELD_BYTES - text.length) {
      h.call.state.output += text;
      await h.advance(2_000);
    }
    h.call.state.output += "b".repeat(
      TOOL_OUTPUT_TAIL_MAX_HELD_BYTES - h.call.state.output.length - 1,
    );
    await h.advance(2_000);
    expect(h.tail().dataset.earlier).toBe("4");
    expect(h.text()).toBe(h.call.state.output.slice(2));
    const before = sliceToolOutput(h.call.state.output, { mode: "before", cursor: 4, limit: 32 });
    expect(before).toMatchObject({ end: 4, text: "😀" });
  });

  test("counts history and trims through a nearby newline, then resets on a same-size rewrite", async () => {
    const cap = TOOL_OUTPUT_TAIL_MAX_HELD_BYTES;
    const h = setup("é😀\n" + "a".repeat(cap - 7));
    await waitFor(() => expect(h.tail().dataset.loading).toBe("no"));
    for (let i = 0; i < 8; i++) {
      await act(async () => {
        fireEvent.click(screen.getByText("earlier"));
      });
    }
    expect(h.text()).toBe(h.call.state.output);
    h.call.state.output += "!";
    await h.advance(2000);
    expect(h.tail().dataset.earlier).toBe("7");
    expect(h.text()).toBe(h.call.state.output.slice(4));
    h.call.state.output = "b".repeat(cap + 1);
    await h.advance(2000);
    expect(h.text()).toBe("b".repeat(32768));
    expect(h.tail().dataset.earlier).toBe(String(cap + 1 - 32768));
  });

  test("an answer the node cannot serve falls back to the row's details", async () => {
    const h = setup("x");
    h.call.state.status = "missing";
    // The first read already raced; the next one answers missing.
    await waitFor(() => expect(h.call.reads.length).toBeGreaterThanOrEqual(1));
    await h.connect();
    await h.frame();
    await waitFor(() => expect(h.tail().dataset.active).toBe("no"));
  });

  test("without a healthy subscription a running call is polled", async () => {
    const h = setup("tick\n");
    await waitFor(() => expect(h.text()).toBe("tick\n"));
    h.call.state.output += "tock\n";
    expect(h.clock.pendingDelays()).toEqual([2_000]);
    await h.advance(2_000);
    await waitFor(() => expect(h.text()).toBe("tick\ntock\n"));
  });
});

describe("expanded running tool row", () => {
  type ToolCall = Extract<NativeMessagePart, { type: "tool-invocation" }>;
  type DetailsLoader = NonNullable<React.ComponentProps<typeof NativeMessage>["loadToolDetails"]>;
  const running: ToolCall = {
    type: "tool-invocation",
    content: "make test",
    toolName: "Bash",
    toolArgs: { command: "make test" },
    toolState: "pending",
    toolUseId: "call-1",
    detailRef: "ref-1",
    createdAt: "2026-11-19T10:00:00.000Z",
  };

  function row(
    part: ToolCall,
    loadToolDetails: DetailsLoader = async (_detailRef: string): Promise<never> => {
      throw new Error("details must not be read while the tail serves the row");
    },
  ) {
    return (
      <TerminalProvider>
        <NativeMessage
          agentExpansionScope="tail-test"
          loadToolDetails={loadToolDetails}
          message={{
            id: "m1",
            role: "assistant",
            content: "",
            createdAt: "2026-11-19T10:00:00.000Z",
            parts: [part],
          }}
        />
      </TerminalProvider>
    );
  }

  test("an edit's deferred diff replaces the tail while the row stays expanded", async () => {
    const editing = {
      ...running,
      detailRef: "edit-diff-ref",
      toolName: "Edit",
      toolArgs: { file_path: "demo.txt" },
    };
    const load: DetailsLoader = async (detailRef) => ({
      detailRef,
      toolDiff: { filePath: "demo.txt", diff: "@@ -1 +1 @@\n-old-line\n+new-line" },
    });
    const h = setup("editing file", row(editing, load));
    fireEvent.click(
      screen.getAllByRole("button").find((button) => button.hasAttribute("aria-expanded"))!,
    );
    await screen.findByText("editing file");
    h.client.respond("changes_measure_legacy_payload", {
      provenanceLabelKey: "changes.provenance.legacy-payload",
      additions: { value: 1, quality: "complete", bound: "exact" },
      deletions: { value: 1, quality: "complete", bound: "exact" },
      changedFiles: 1,
      contentLines: null,
      reasonKeys: [],
      files: [
        {
          pathId: "legacy:demo",
          oldPathDisplay: "demo.txt",
          newPathDisplay: "demo.txt",
          status: "modified",
          fileKind: "text",
          bodyAvailability: "available",
          reasonKey: null,
          truncated: false,
          hunks: [
            {
              header: "@@ -1 +1 @@",
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 1,
              lines: [
                { type: "remove", text: "old-line", oldLine: 1, newLine: null },
                { type: "add", text: "new-line", oldLine: null, newLine: 1 },
              ],
            },
          ],
        },
      ],
    });
    h.rerender(
      row(
        {
          ...editing,
          toolState: "success",
          toolDiff: { filePath: "demo.txt", deferred: true },
        },
        load,
      ),
    );
    await screen.findByText("new-line", { exact: false });
  });

  test("expanding shows the tail with its truncation marker; collapsing stops it", async () => {
    const output = `${"x".repeat(50_000)}\nlast line\n`;
    const h = setup(output, row(running));
    expect(h.call.reads).toHaveLength(0);
    const trigger = screen
      .getAllByRole("button")
      .find((button) => button.hasAttribute("aria-expanded"))!;
    fireEvent.click(trigger);
    await waitFor(() => expect(screen.getByText(/last line/)).toBeTruthy());
    expect(screen.getByTestId("tool-output-truncation").textContent).toContain(
      "of earlier output not shown",
    );
    expect(screen.getByRole("button", { name: "Load earlier" })).toBeTruthy();
    await h.connect();
    await waitFor(() =>
      expect(h.lastKeys()).toEqual([
        formatToolOutputPushKey({ ...SESSION, toolUseId: "call-1", messageId: "m1" }),
      ]),
    );
    fireEvent.click(trigger);
    await waitFor(() => expect(h.lastKeys()).toEqual([]));
  });
});
