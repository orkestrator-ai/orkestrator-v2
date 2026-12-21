import { expect, mock, test } from "bun:test";
import { createCommandRegistry } from "./registry.js";
import type { CommandContext } from "./context.js";

const args = {
  environmentId: "env-1",
  agent: "codex",
  logicalSessionKey: "tab-1",
  providerSessionId: "session",
  itemId: "q-1",
};

const dismiss = () => createCommandRegistry().get("dismiss_native_async_question")!;

test("dismissing an inline question forwards to the native agent service", async () => {
  const dismissAsyncQuestion = mock(async () => undefined);
  const context = { nativeAgents: { dismissAsyncQuestion } } as unknown as CommandContext;
  expect(await dismiss()(args, context)).toEqual({ ok: true });
  expect(dismissAsyncQuestion).toHaveBeenCalledWith(args);
});

test.each(["claude", "opencode", "pi"])(
  "dismissing refuses a %s session without touching the service",
  async (agent) => {
    const dismissAsyncQuestion = mock(async () => undefined);
    const context = { nativeAgents: { dismissAsyncQuestion } } as unknown as CommandContext;
    await expect(dismiss()({ ...args, agent }, context)).rejects.toThrow(
      "Only Codex supports asynchronous questions",
    );
    expect(dismissAsyncQuestion).not.toHaveBeenCalled();
  },
);

test("dismissing fails when the native agent service is unavailable", async () => {
  await expect(dismiss()(args, {} as CommandContext)).rejects.toThrow(
    "Native agent service is unavailable",
  );
});
