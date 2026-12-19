import { afterEach, expect, spyOn, test } from "bun:test";
import { useRef } from "react";
import { cleanupNodeScopes, FakeNodeClient, renderInNodeScope } from "@/test/render-in-node-scope";
import { useMailDraftFocus } from "./useMailDraftFocus";

const key = "codex:env-1:env-env-1%3Atab-1";
const command = "report_mail_draft_focus";

function Native({ draftKey }: { draftKey?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useMailDraftFocus(ref, draftKey);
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
