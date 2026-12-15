import { expect, test, spyOn, afterEach, mock } from "bun:test";
import * as backend from "./backend";
import { appCommandScope } from "./node-scope-slots";
import { submitClaudeTmuxAddressAll } from "./claude-tmux-address-all";

const input = {
  environmentId: "env",
  tabId: "tab",
  sessionId: "session",
  messages: [{ id: "review", role: "assistant" }],
};
afterEach(() => mock.restore());
test("binds Address All to the observed tmux session and review, then reads back a lost reply", async () => {
  const owner = { installationId: "owner", namespace: "namespace" };
  const start = mock(async () => {
    throw new Error("lost reply");
  });
  const read = mock(async () => ({
    ...owner,
    operation: start.mock.calls.length
      ? {
          operationId: "op",
          revision: 2,
          stage: "submitted",
          state: "succeeded",
          actions: [],
          tabId: "tab",
        }
      : null,
  }));
  spyOn(backend, "tabActions").mockReturnValue({
    get_tab_action: read,
    start_reviewed_prompt: start,
  } as unknown as ReturnType<typeof backend.tabActions>);
  expect(await submitClaudeTmuxAddressAll(appCommandScope(), input)).toBe("tab");
  expect(start).toHaveBeenCalledTimes(1);
  expect(start).toHaveBeenCalledWith(
    expect.objectContaining({
      tabId: "tab",
      sessionId: "session",
      messageId: "review",
      kind: "tmux-address",
    }),
  );
  expect(read.mock.calls[0]).toEqual(read.mock.calls[1]);
});
test("refuses a stale review after another user message", async () => {
  await expect(
    submitClaudeTmuxAddressAll(appCommandScope(), {
      ...input,
      messages: [...input.messages, { id: "later", role: "user" }],
    }),
  ).rejects.toThrow("latest");
});
