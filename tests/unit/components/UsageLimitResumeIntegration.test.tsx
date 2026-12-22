/**
 * "Resume at reset" from a stopped tab to the message at the reset: the real tab,
 * hooks and command wrappers over the real registry, service and storage. Only the
 * native transport, the agent and the clock are replaced.
 */
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { environmentStore } from "@/stores/environmentStore";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { createSessionKey } from "@/lib/utils";
import * as native from "@/lib/native/backend";
import * as realVirtualizedMessageList from "@/components/chat/VirtualizedMessageList";
import type { CommandContext } from "../../../apps/backend/src/core/commands/index.js";
import { createCommandRegistry } from "../../../apps/backend/src/core/commands/registry.js";
import { nativeAgentSessionStorageKey } from "../../../apps/backend/src/core/native-agent/index.js";
import {
  createProviderStub,
  withService,
} from "../../../apps/backend/src/core/native-agent/service-projection-test-support.js";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";

const HOUR = 60 * 60_000;
const TAB = "tab-limit";
const realVirtualizedMessageListSnapshot = { ...realVirtualizedMessageList };
mock.module("@/components/chat/VirtualizedMessageList", () => ({
  ...realVirtualizedMessageListSnapshot,
  // The real list renders only what is in its viewport, which a test has none of.
  VirtualizedMessageList: ({ footer }: { footer?: ReactNode }) => <div>{footer}</div>,
}));
const { AgentNativeTab } = await import("@/components/native-agent/AgentNativeTab");

afterEach(cleanup);
afterAll(() => {
  mock.module("@/components/chat/VirtualizedMessageList", () => realVirtualizedMessageListSnapshot);
});

test("a stopped tab sets the resume, shows a cancel made elsewhere, and continues once at the reset", async () => {
  const start = Date.now();
  const resetsAt = start + HOUR;
  const clock = { offset: 0 };
  const { provider, send } = createProviderStub("claude");
  await withService(
    {
      prefix: "ork-usage-resume-",
      provider: async () => provider,
      now: () => Date.now() + clock.offset,
      usageLimitStops: {
        automatic: async () => false,
        noteTurnEnded: () => undefined,
        handleLimitStop: async () => "stop",
        stoppedTurnLimit: async () => ({ status: "limited", resetsAt }),
        nextTurnLimit: async () => ({ status: "room" }),
      },
    },
    async ({ storage, service }) => {
      const identity = {
        environmentId: "env-1",
        agent: "claude" as const,
        logicalSessionKey: createSessionKey("env-1", TAB),
      };
      const key = nativeAgentSessionStorageKey("env-1", "claude", identity.logicalSessionKey);
      await storage.getOrCreateNativeAgentSession(
        { key, ...identity, origin: "interactive-native" },
        async () => "provider-session",
      );
      await storage.dispatchNativeAgentPromptOnce(key, "request-1", async () => ({
        dispatched: true,
        mode: "build",
      }));
      await storage.updateNativeAgentUsageLimitStop(key, "request-1", () => ({
        requestId: "request-1",
        providerSessionId: "provider-session",
        state: "available",
        resetsAt: new Date(resetsAt).toISOString(),
        stoppedAt: new Date(start).toISOString(),
      }));

      const commands = createCommandRegistry();
      const context = {
        storage,
        nativeAgents: service,
        emit: () => undefined,
      } as unknown as CommandContext;
      const run = async (name: string, args: Record<string, unknown> = {}) => {
        const handler = commands.get(name);
        if (!handler) throw new Error(`Unknown backend command: ${name}`);
        return handler(args, context);
      };
      const transport = spyOn(native, "invoke").mockImplementation(
        async (name, args) => (await run(name, args)) as never,
      );
      appCommandStore(environmentStore).setState({
        environments: [
          { ...(await storage.getEnvironment("env-1")), setupPhase: "ready" } as never,
        ],
      });
      const settle = async () => {
        while (service.usageLimitResumes.pendingTasks().length > 0) {
          await Promise.all(service.usageLimitResumes.pendingTasks());
        }
      };
      const open = () =>
        renderInAppCommandScope(
          <AgentNativeTab
            tabId={TAB}
            isActive
            data={{
              platform: "claude",
              environmentId: "env-1",
              sessionId: "provider-session",
              isLocal: true,
            }}
          />,
        );
      try {
        open();
        fireEvent.click(await screen.findByRole("button", { name: "Resume at reset" }));
        expect(await screen.findByText(/^Resumes at /)).toBeTruthy();
        expect((await storage.getNativeAgentSession(key))?.usageLimitStop).toMatchObject({
          state: "scheduled",
        });

        // Another window cancels; this one keeps no answer of its own over it.
        await act(async () => {
          await run("set_native_agent_usage_limit_resume", {
            ...identity,
            requestId: "request-1",
            action: "cancel",
          });
        });
        expect(
          await screen.findByRole("button", { name: "Resume at reset" }, { timeout: 10_000 }),
        ).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Resume at reset" }));
        expect(await screen.findByText(/^Resumes at /)).toBeTruthy();

        // Closing the view is not a cancel: the backend owns the resume.
        cleanup();
        service.usageLimitResumes.runDue();
        await settle();
        expect(send).not.toHaveBeenCalled();
        clock.offset = HOUR + 60_000;
        service.usageLimitResumes.runDue();
        await settle();
        service.usageLimitResumes.runDue();
        await settle();
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0]?.[0]).toBe("provider-session");
        expect(send.mock.calls[0]?.[2]).toMatchObject({
          mode: "build",
          requestId: "usage-limit-resend:1:request-1",
        });

        appCommandStore(nativeAgentProjectionStore).getState().reset();
        transport.mockClear();
        open();
        await screen.findByRole("textbox");
        await waitFor(async () => {
          const reads = transport.mock.calls.map(([name]) => name);
          expect(reads.some((name) => /native_agent_(live|session_state)_update/.test(name))).toBe(
            true,
          );
        });
        await act(async () => {
          await Promise.allSettled(transport.mock.results.map((result) => result.value));
        });
        expect((await service.getProjection(identity))?.usageLimitStop).toBeUndefined();
        expect(screen.queryByRole("group", { name: "Usage limit" }) === null).toBe(true);
      } finally {
        cleanup();
        transport.mockRestore();
        appCommandStore(environmentStore).setState({ environments: [] });
        appCommandStore(nativeAgentProjectionStore).getState().reset();
      }
    },
  );
}, 30_000);
