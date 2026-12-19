import { afterEach, expect, spyOn, test } from "bun:test";
import { useRef } from "react";
import { act } from "@testing-library/react";
import { unknownCommand, unsupportedVersion } from "@orkestrator/protocol/contract/errors";
import { cleanupNodeScopes, FakeNodeClient, renderInNodeScope } from "@/test/render-in-node-scope";
import { useMailDraftFocus } from "./useMailDraftFocus";

const key = "codex:env-1:env-env-1%3Atab-1";
const command = "report_mail_draft_focus";

function Native({ draftKey, submitted }: { draftKey?: string; submitted?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useMailDraftFocus(ref, draftKey, submitted);
  return (
    <div ref={ref}>
      <button type="button">Menu</button>
      <div role="textbox" className="native-compose-input" contentEditable tabIndex={0} />
    </div>
  );
}

function Tmux() {
  const ref = useRef<HTMLTextAreaElement>(null);
  useMailDraftFocus(ref, "claude-tmux:env-1:tab");
  return <textarea ref={ref} />;
}

afterEach(cleanupNodeScopes);

test("only the active nonempty editor holds mail on its own node, even when focus survives a tab switch", () => {
  const focus = spyOn(document, "hasFocus").mockReturnValue(true);
  try {
    const client = new FakeNodeClient({
      domains: { "native-sessions": { min: 1, max: 9 } },
      invoke: { [command]: undefined },
    });
    const view = renderInNodeScope(<Native />, { client, role: "leaf" });
    const reports = () => client.calls(command).map(({ args }) => args.draftKey);
    view.getByRole("textbox").focus();
    expect(reports()).toEqual([]);
    view.rerender(<Native draftKey={key} />);
    expect(reports()).toEqual([key]);
    view.getByRole("button").focus();
    expect(reports()).toEqual([key, null]);
    view.getByRole("textbox").focus();
    view.rerender(<Native />);
    expect(reports()).toEqual([key, null, key, null]);
    view.rerender(<Native draftKey={key} />);
    view.unmount();
    expect(reports()).toEqual([key, null, key, null, key, null]);
    expect(client.calls(command)[0]?.envelope).toEqual({ domain: "native-sessions", version: 9 });
  } finally {
    focus.mockRestore();
  }
});

test("an unchanged submitted copy names its request, and an edit reports at once without it", async () => {
  const focus = spyOn(document, "hasFocus").mockReturnValue(true);
  const timers = captureRenewals();
  try {
    const client = new FakeNodeClient({
      domains: { "native-sessions": { min: 1, max: 9 } },
      invoke: { [command]: undefined },
    });
    const view = renderInNodeScope(<Native draftKey={key} submitted="request-1" />, {
      client,
      role: "leaf",
    });
    const reports = () =>
      client.calls(command).map(({ args }) => ({
        draftKey: args.draftKey,
        submittedRequestId: args.submittedRequestId,
      }));
    view.getByRole("textbox").focus();
    expect(reports()).toEqual([{ draftKey: key, submittedRequestId: "request-1" }]);
    await timers.renew();
    expect(reports()[1]).toEqual({ draftKey: key, submittedRequestId: "request-1" });
    // An edit drops the composer's request id: the hold is renewed at once,
    // without it, rather than four seconds later, and nothing is released.
    view.rerender(<Native draftKey={key} />);
    expect(reports().slice(2)).toEqual([{ draftKey: key, submittedRequestId: undefined }]);
    // Releases never carry an id.
    view.getByRole("button").focus();
    expect(reports().at(-1)).toEqual({ draftKey: null, submittedRequestId: undefined });
    // Unfocused, a change of id reports nothing.
    view.rerender(<Native draftKey={key} submitted="request-2" />);
    expect(reports()).toHaveLength(4);
  } finally {
    timers.restore();
    focus.mockRestore();
  }
});

test("window blur releases a focused tmux draft and returning renews it", () => {
  const focus = spyOn(document, "hasFocus").mockReturnValue(false);
  try {
    const client = new FakeNodeClient({ invoke: { [command]: undefined } });
    const view = renderInNodeScope(<Tmux />, { client });
    view.getByRole("textbox").focus();
    expect(client.calls(command)).toHaveLength(0);
    focus.mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    focus.mockReturnValue(false);
    window.dispatchEvent(new Event("blur"));
    focus.mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    const calls = client.calls(command);
    const editorId = calls[0]?.args.editorId;
    expect(calls.map(({ args }) => args)).toEqual([
      { editorId, sequence: 1, draftKey: "claude-tmux:env-1:tab" },
      { editorId, sequence: 2, draftKey: null },
      { editorId, sequence: 3, draftKey: "claude-tmux:env-1:tab" },
    ]);
  } finally {
    focus.mockRestore();
  }
});

/** Runs the hook's renewal timer by hand: what four more seconds would do. */
function captureRenewals() {
  const ticks: (() => void)[] = [];
  const spy = spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
    ticks.push(callback);
    return ticks.length as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval);
  return {
    renew: async () => {
      await act(async () => {
        for (const tick of ticks) tick();
        await Promise.resolve();
      });
    },
    restore: () => spy.mockRestore(),
  };
}

async function settle() {
  await act(async () => {
    for (let index = 0; index < 5; index++) await Promise.resolve();
  });
}

test("a negotiated node below the command's version is never asked, focused or renewing", async () => {
  const focus = spyOn(document, "hasFocus").mockReturnValue(true);
  const timers = captureRenewals();
  try {
    const client = new FakeNodeClient({
      domains: { "native-sessions": { min: 3, max: 8 } },
      invoke: { [command]: undefined },
    });
    const view = renderInNodeScope(<Native draftKey={key} />, { client, role: "leaf" });
    view.getByRole("textbox").focus();
    await settle();
    await timers.renew();
    await timers.renew();
    expect(client.calls(command)).toHaveLength(0);
  } finally {
    timers.restore();
    focus.mockRestore();
  }
});

for (const [label, refusal] of [
  ["unknown-command", () => unknownCommand(command, "native-sessions")],
  [
    "unsupported-version",
    () => unsupportedVersion({ domain: "native-sessions", range: { min: 3, max: 8 }, version: 9 }),
  ],
] as const) {
  test(`${label} stops renewals until the node's next connection generation`, async () => {
    const focus = spyOn(document, "hasFocus").mockReturnValue(true);
    const timers = captureRenewals();
    try {
      const client = new FakeNodeClient({
        invoke: {
          [command]: () => {
            throw refusal();
          },
        },
      });
      const view = renderInNodeScope(<Native draftKey={key} />, { client, role: "leaf" });
      view.getByRole("textbox").focus();
      await settle();
      expect(client.calls(command)).toHaveLength(1);
      await timers.renew();
      await timers.renew();
      expect(client.calls(command)).toHaveLength(1);

      // The node is upgraded in place: its next hello advertises the command,
      // and the still-focused draft holds at once, without a remount.
      client.respond(command, undefined);
      act(() => client.setHello({ domains: { "native-sessions": { min: 3, max: 9 } } }));
      await settle();
      expect(client.calls(command).map(({ args }) => args.draftKey)).toEqual([key, key]);
      await timers.renew();
      expect(client.calls(command)).toHaveLength(3);
    } finally {
      timers.restore();
      focus.mockRestore();
    }
  });
}

test("a reconnect after a gap retries a node that refused, and a late refusal from before it is ignored", async () => {
  const focus = spyOn(document, "hasFocus").mockReturnValue(true);
  const timers = captureRenewals();
  try {
    let refuse: ((error: unknown) => void) | undefined;
    const client = new FakeNodeClient({
      invoke: {
        [command]: () =>
          new Promise((_resolve, reject) => {
            refuse = reject;
          }),
      },
    });
    const view = renderInNodeScope(<Native draftKey={key} />, { client, role: "leaf" });
    view.getByRole("textbox").focus();
    await settle();
    expect(client.calls(command)).toHaveLength(1);
    // The connection drops and comes back while that report is unanswered.
    act(() => client.connection.set("lapsed"));
    client.respond(command, undefined);
    act(() => client.connection.set("live"));
    await settle();
    expect(client.calls(command)).toHaveLength(2);
    // The old generation's refusal lands late; renewals carry on.
    refuse?.(unknownCommand(command, "native-sessions"));
    await settle();
    await timers.renew();
    expect(client.calls(command)).toHaveLength(3);
  } finally {
    timers.restore();
    focus.mockRestore();
  }
});
