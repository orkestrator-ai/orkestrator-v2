import { expect, mock, spyOn, test } from "bun:test";
import { codexConnection, httpProvider } from "../agent-provider-test-support.js";
import {
  createProviderStub,
  waitForCondition,
  withService,
} from "./service-projection-test-support.js";

const tab = {
  environmentId: "env-1",
  agent: "codex" as const,
  logicalSessionKey: "env-env-1:codex-tab",
};

test("a Codex tab racing the opening prompt connects before the first send completes", async () => {
  const created = Promise.withResolvers<string>();
  const accepted = Promise.withResolvers<void>();
  const { provider, requests } = httpProvider((url) => {
    if (url.endsWith("/runtime-health")) return Response.json({ summary: {}, notices: [] });
    if (url.endsWith("/config")) return Response.json({ model: "gpt-held" });
    return Response.json({ status: "idle" });
  }, codexConnection);
  const stub = createProviderStub("codex", {
    createSession: async () => created.promise,
    send: async () => accepted.promise,
    sessionStateSnapshot: provider.sessionStateSnapshot!.bind(provider),
  });
  const resolveModel = mock(async () => ({ modelId: "gpt-offered" }));
  stub.provider.resolveDefaultModel = resolveModel;
  await withService(
    { prefix: "codex-tab-start-", provider: async () => stub.provider },
    async ({ service, storage }) => {
      const reads = spyOn(storage, "getNativeAgentSession");
      const creates = spyOn(storage, "getOrCreateNativeAgentSession");
      const dispatch = service.dispatchPrompt({
        ...tab,
        model: "gpt-held",
        prompt: "start",
        requestId: "first",
      });
      try {
        await waitForCondition(() => stub.createSession.mock.calls.length === 1);
        const before = reads.mock.calls.length;
        const tabs = Promise.all([service.ensureSession(tab), service.ensureSession(tab)]);
        await waitForCondition(() => reads.mock.calls.length >= before + 2);
        created.resolve("provider-session");
        await waitForCondition(() => stub.send.mock.calls.length === 1);
        await waitForCondition(() => stub.registerSession.mock.calls.length >= 2);
        for (const session of await tabs) {
          expect(session.providerSessionId).toBe("provider-session");
          expect(session.controls?.modelId).toBe("gpt-held");
        }
        expect(resolveModel).not.toHaveBeenCalled();
        expect(creates).toHaveBeenCalledTimes(1);
        expect(stub.createSession).toHaveBeenCalledTimes(1);
        const state = await service.getSessionStateUpdate({ ...tab, viewVersion: 1 });
        expect(state).toMatchObject({
          status: "snapshot",
          value: { connection: "connected", runtimeHealthAuthoritative: false },
        });
        expect(requests.some(({ url }) => url.endsWith("/runtime-health"))).toBe(false);
      } finally {
        created.resolve("provider-session");
        accepted.resolve();
        await dispatch;
        reads.mockRestore();
        creates.mockRestore();
      }
      const ready = await service.getSessionStateUpdate({
        ...tab,
        viewVersion: 1,
        forceSnapshot: true,
      });
      expect(ready).toMatchObject({
        status: "snapshot",
        value: { runtimeHealthAuthoritative: true },
      });
      expect(requests.some(({ url }) => url.endsWith("/runtime-health"))).toBe(true);
    },
  );
});

test("a failed Codex create leaves the tab free to try again", async () => {
  let attempts = 0;
  const stub = createProviderStub("codex", {
    createSession: async () => {
      if (++attempts === 1) throw new Error("create unavailable");
      return "replacement";
    },
  });
  await withService(
    { prefix: "codex-tab-retry-", provider: async () => stub.provider },
    async ({ service }) => {
      await expect(service.ensureSession(tab)).rejects.toThrow("create unavailable");
      await expect(service.ensureSession(tab)).resolves.toMatchObject({
        providerSessionId: "replacement",
      });
      expect(attempts).toBe(2);
    },
  );
});
